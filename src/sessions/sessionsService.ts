import {
	ConflictException,
	GoneException,
	Inject,
	Injectable,
	NotFoundException,
	UnprocessableEntityException,
} from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
	DATABASE,
	type Database,
	isUniqueViolation,
	type Queryable,
} from '../database/database.ts';

/** The schema version of the events this API writes itself, such as the user's message. */
export const USER_MESSAGE_SCHEMA_VERSION = 1;

/** Default and user titles share the same single-line limit. */
const TITLE_LENGTH = 60;

// Keep this fixed SQL list in sync with the predicate of the runs_one_active index.
const ACTIVE_RUN_STATES = "('setting_up', 'running', 'waiting_for_input', 'cancelling')";

export interface PromptInput {
	sessionId: string;
	promptId: string;
	text: string;
	/** Only "none" for now: projects wait for their registration to be designed. */
	workspace?: 'none';
}

export interface PromptAccepted {
	sessionId: string;
	conversationId: string;
	runId: string;
	/** Whether this is the first time the prompt arrived; false for a prompt sent again. */
	created: boolean;
}

export interface SessionSummary {
	id: string;
	title: string;
	createdAt: string;
}

export interface OpenSession extends SessionSummary {
	conversationId: string;
	workspace: 'none';
	activeRun: { id: string; state: string } | null;
}

interface SessionRow {
	id: string;
	title: string;
	created_at: Date;
}

function summary(row: SessionRow): SessionSummary {
	return { id: row.id, title: row.title, createdAt: row.created_at.toISOString() };
}

export interface EventPage {
	conversationId: string;
	events: StoredEvent[];
	/** Present only when the caller supplied a page size. */
	hasMore?: boolean;
}

interface EventQuery {
	after: number;
	limit: number | undefined;
	conversationId: string | undefined;
}

export interface StoredEvent {
	number: number;
	type: string;
	schemaVersion: number;
	runId: string | null;
	authorUserId: string | null;
	payload: unknown;
	createdAt: string;
}

/**
 * Sessions, their conversations and their events, as the flows
 * [create-session](https://github.com/Mikode13/harness-docs/blob/main/flows/create-session.md)
 * and prompt-and-reconnect describe them. Every query is scoped to its user.
 */
@Injectable()
export class SessionsService {
	constructor(@Inject(DATABASE) private readonly db: Database) {}

	async acceptPrompt(userId: string, input: PromptInput): Promise<PromptAccepted> {
		// A copy of the prompt that raced another can fail on a constraint the other one took; the
		// second attempt then finds what the first stored, or the session it created.
		for (let attempt = 1; ; attempt += 1) {
			try {
				return await this.db.transaction(async tx => {
					const known = await findPrompt(tx, userId, input.promptId);
					if (known !== undefined) return known;
					return await acceptNewPrompt(tx, userId, input);
				});
			} catch (error) {
				const raced =
					isUniqueViolation(error, 'runs_prompt_once') || isUniqueViolation(error, 'sessions_pkey');
				if (raced && attempt < 2) continue;
				if (isUniqueViolation(error, 'runs_one_active')) throw busy();
				throw error;
			}
		}
	}

	async list(userId: string): Promise<SessionSummary[]> {
		const { rows } = await this.db.query<SessionRow>(
			'SELECT id, title, created_at FROM sessions WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC',
			[userId],
		);
		return rows.map(summary);
	}

	async open(userId: string, sessionId: string): Promise<OpenSession> {
		const { rows } = await this.db.query<
			SessionRow & {
				workspace: 'none';
				conversation_id: string;
				run_id: string | null;
				state: string | null;
			}
		>(
			`SELECT s.id, s.title, s.created_at, s.workspace, c.id AS conversation_id, r.id AS run_id, r.state
			 FROM sessions s
			 JOIN conversations c ON c.user_id = s.user_id AND c.session_id = s.id AND c.archived_at IS NULL
			 LEFT JOIN runs r ON r.conversation_id = c.id AND r.user_id = s.user_id
			   AND r.state IN ${ACTIVE_RUN_STATES}
			 WHERE s.user_id = $1 AND s.id = $2 AND s.deleted_at IS NULL`,
			[userId, sessionId],
		);
		const row = rows[0];
		if (!row) throw new NotFoundException();
		return {
			...summary(row),
			workspace: row.workspace,
			conversationId: row.conversation_id,
			activeRun: row.run_id && row.state ? { id: row.run_id, state: row.state } : null,
		};
	}

	async rename(userId: string, sessionId: string, title: string): Promise<SessionSummary> {
		const { rows } = await this.db.query<SessionRow>(
			`UPDATE sessions SET title = $3, title_set_by_user = true
			 WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
			 RETURNING id, title, created_at`,
			[userId, sessionId, sessionTitle(title)],
		);
		if (!rows[0]) throw new NotFoundException();
		return summary(rows[0]);
	}

	async clear(
		userId: string,
		sessionId: string,
		expectedId: string,
	): Promise<{ conversationId: string }> {
		return this.db.transaction(async tx => {
			const current = await lockIdleSession(tx, userId, sessionId);
			// A repeated clear must never archive the conversation created by the first one.
			if (current.id !== expectedId) throw conversationChanged();
			await tx.query(
				'UPDATE conversations SET archived_at = now() WHERE user_id = $1 AND id = $2',
				[userId, current.id],
			);
			return { conversationId: await startConversation(tx, userId, sessionId) };
		});
	}

	async remove(userId: string, sessionId: string): Promise<void> {
		await this.db.transaction(async tx => {
			await lockIdleSession(tx, userId, sessionId);
			await tx.query('UPDATE sessions SET deleted_at = now() WHERE user_id = $1 AND id = $2', [
				userId,
				sessionId,
			]);
		});
	}

	async events(
		userId: string,
		sessionId: string,
		{ after, limit, conversationId: expectedId }: EventQuery,
	): Promise<EventPage> {
		const { conversationId } = await this.open(userId, sessionId);
		if (expectedId !== undefined && expectedId !== conversationId) throw conversationChanged();
		const { rows } = await this.db.query<{
			number: string;
			type: string;
			schema_version: number;
			run_id: string | null;
			author_user_id: string | null;
			payload: unknown;
			created_at: Date;
		}>(
			`SELECT number, type, schema_version, run_id, author_user_id, payload, created_at
			 FROM events WHERE conversation_id = $1 AND number > $2 ORDER BY number LIMIT $3`,
			[conversationId, after, limit === undefined ? null : limit + 1],
		);
		return {
			conversationId,
			...(limit === undefined ? {} : { hasMore: rows.length > limit }),
			events: (limit === undefined ? rows : rows.slice(0, limit)).map(row => ({
				number: Number(row.number),
				type: row.type,
				schemaVersion: row.schema_version,
				runId: row.run_id,
				authorUserId: row.author_user_id,
				payload: row.payload,
				createdAt: row.created_at.toISOString(),
			})),
		};
	}
}

function busy(): ConflictException {
	return new ConflictException('A run of this conversation is not ended.');
}

async function findPrompt(
	db: Queryable,
	userId: string,
	promptId: string,
): Promise<PromptAccepted | undefined> {
	const { rows } = await db.query<{ run_id: string; conversation_id: string; session_id: string }>(
		`SELECT r.id AS run_id, r.conversation_id, c.session_id
		 FROM runs r JOIN conversations c ON c.id = r.conversation_id
		 WHERE r.user_id = $1 AND r.prompt_id = $2`,
		[userId, promptId],
	);
	const row = rows[0];
	return row === undefined
		? undefined
		: {
				sessionId: row.session_id,
				conversationId: row.conversation_id,
				runId: row.run_id,
				created: false,
			};
}

async function acceptNewPrompt(
	tx: Queryable,
	userId: string,
	input: PromptInput,
): Promise<PromptAccepted> {
	const session = await lockSession(tx, userId, input.sessionId);
	if (session?.deleted_at != null) throw new GoneException('The session is deleted.');

	if (session === undefined) {
		if (input.workspace !== 'none') {
			throw new UnprocessableEntityException(
				'The first prompt of a session says its projects, and only "none" is supported for now.',
			);
		}
		await tx.query('INSERT INTO sessions (user_id, id, title, workspace) VALUES ($1, $2, $3, $4)', [
			userId,
			input.sessionId,
			sessionTitle(input.text),
			'none',
		]);
		await startConversation(tx, userId, input.sessionId);
	}

	const conversation = await lockConversation(tx, userId, input.sessionId);

	// With the conversation locked, a copy of this prompt that was accepted meanwhile is visible:
	// it answers with that run rather than finding the conversation busy with it.
	const accepted = await findPrompt(tx, userId, input.promptId);
	if (accepted !== undefined) return accepted;

	await requireIdle(tx, userId, conversation.id);

	const runId = uuidv7();
	await tx.query(
		"INSERT INTO runs (id, user_id, conversation_id, prompt_id, state) VALUES ($1, $2, $3, $4, 'setting_up')",
		[runId, userId, conversation.id, input.promptId],
	);
	await tx.query(
		`INSERT INTO events (conversation_id, number, author_user_id, type, schema_version, payload)
		 VALUES ($1, $2, $3, 'user_message', $4, $5)`,
		[
			conversation.id,
			conversation.next_event_number,
			userId,
			USER_MESSAGE_SCHEMA_VERSION,
			JSON.stringify({ promptId: input.promptId, text: input.text }),
		],
	);
	await tx.query(
		'UPDATE conversations SET next_event_number = next_event_number + 1 WHERE id = $1',
		[conversation.id],
	);

	return { sessionId: input.sessionId, conversationId: conversation.id, runId, created: true };
}

function conversationChanged(): ConflictException {
	return new ConflictException('The active conversation changed. Reopen the session.');
}

async function startConversation(
	tx: Queryable,
	userId: string,
	sessionId: string,
): Promise<string> {
	const id = uuidv7();
	await tx.query('INSERT INTO conversations (id, user_id, session_id) VALUES ($1, $2, $3)', [
		id,
		userId,
		sessionId,
	]);
	return id;
}

async function lockSession(tx: Queryable, userId: string, sessionId: string) {
	const { rows: sessions } = await tx.query<{ deleted_at: Date | null }>(
		'SELECT deleted_at FROM sessions WHERE user_id = $1 AND id = $2 FOR UPDATE',
		[userId, sessionId],
	);
	return sessions[0];
}

async function lockConversation(tx: Queryable, userId: string, sessionId: string) {
	const { rows: conversations } = await tx.query<{ id: string; next_event_number: string }>(
		'SELECT id, next_event_number FROM conversations WHERE user_id = $1 AND session_id = $2 AND archived_at IS NULL FOR UPDATE',
		[userId, sessionId],
	);
	const conversation = conversations[0];
	if (conversation === undefined)
		throw new Error(`Session ${sessionId} has no active conversation.`);
	return conversation;
}

async function requireIdle(tx: Queryable, userId: string, conversationId: string): Promise<void> {
	const { rows: active } = await tx.query<{ id: string }>(
		`SELECT id FROM runs WHERE conversation_id = $1 AND user_id = $2
		 AND state IN ${ACTIVE_RUN_STATES}`,
		[conversationId, userId],
	);
	if (active.length > 0) throw busy();
}

// Serialize clear and delete with prompt acceptance. Always lock the session first.
async function lockIdleSession(tx: Queryable, userId: string, sessionId: string) {
	const session = await lockSession(tx, userId, sessionId);
	if (session?.deleted_at !== null) throw new NotFoundException();
	const conversation = await lockConversation(tx, userId, sessionId);
	await requireIdle(tx, userId, conversation.id);
	return conversation;
}

function sessionTitle(text: string): string {
	const line = text.trim().replace(/\s+/g, ' ');
	// Count code points so truncation cannot split a surrogate pair.
	const characters = Array.from(line);
	if (characters.length <= TITLE_LENGTH) return line === '' ? 'New session' : line;
	return `${characters
		.slice(0, TITLE_LENGTH - 1)
		.join('')
		.trimEnd()}…`;
}
