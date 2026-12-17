import {
	BadRequestException,
	Body,
	Controller,
	Delete,
	Get,
	HttpCode,
	Param,
	Patch,
	Post,
	Query,
	Req,
	Res,
} from '@nestjs/common';
import { validate, version } from 'uuid';
import type { AuthenticatedRequest } from '../auth/apiKeyGuard.ts';
import {
	type EventPage,
	type OpenSession,
	type PromptAccepted,
	type SessionSummary,
	SessionsService,
} from './sessionsService.ts';

/** Ids a client generates are UUIDs of version 7, whose first part is the time they were made. */
function uuidV7(value: unknown, name: string): string {
	if (typeof value !== 'string' || !validate(value) || version(value) !== 7) {
		throw new BadRequestException(`${name} must be a UUID of version 7.`);
	}
	return value.toLowerCase();
}

function userOf(request: AuthenticatedRequest): string {
	if (request.userId === undefined) throw new Error('A route that needs a user ran without one.');
	return request.userId;
}

// In Unicode mode a valid pair matches as one code point. Reject lone surrogates
// before PostgreSQL parses the message as JSONB or a title loses the character.
function isValidText(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.trim() !== '' &&
		!value.includes('\0') &&
		!/\p{Surrogate}/u.test(value)
	);
}

function wholeNumber(value: unknown, name: string): number {
	if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
		throw new BadRequestException(`${name} must be a non-negative whole number.`);
	}
	return Number(value);
}

interface StatusResponse {
	status(code: number): unknown;
}

@Controller('sessions')
export class SessionsController {
	constructor(private readonly sessions: SessionsService) {}

	@Get()
	list(@Req() request: AuthenticatedRequest): Promise<SessionSummary[]> {
		return this.sessions.list(userOf(request));
	}

	@Get(':sessionId')
	open(
		@Req() request: AuthenticatedRequest,
		@Param('sessionId') sessionId: string,
	): Promise<OpenSession> {
		return this.sessions.open(userOf(request), uuidV7(sessionId, 'sessionId'));
	}

	@Patch(':sessionId')
	rename(
		@Req() request: AuthenticatedRequest,
		@Param('sessionId') sessionId: string,
		@Body() body: unknown,
	): Promise<SessionSummary> {
		const { title } = (body ?? {}) as Record<string, unknown>;
		if (!isValidText(title)) {
			throw new BadRequestException('The title must be non-empty Unicode text without NUL.');
		}
		return this.sessions.rename(userOf(request), uuidV7(sessionId, 'sessionId'), title);
	}

	@Post(':sessionId/clear')
	@HttpCode(200)
	clear(
		@Req() request: AuthenticatedRequest,
		@Param('sessionId') sessionId: string,
		@Body() body: unknown,
	): Promise<{ conversationId: string }> {
		const { conversationId } = (body ?? {}) as Record<string, unknown>;
		return this.sessions.clear(
			userOf(request),
			uuidV7(sessionId, 'sessionId'),
			uuidV7(conversationId, 'conversationId'),
		);
	}

	@Delete(':sessionId')
	@HttpCode(204)
	remove(
		@Req() request: AuthenticatedRequest,
		@Param('sessionId') sessionId: string,
	): Promise<void> {
		return this.sessions.remove(userOf(request), uuidV7(sessionId, 'sessionId'));
	}

	/**
	 * Sends a prompt. The first prompt to a session id creates the session. A prompt whose id was
	 * already accepted answers 200 with the run of the first time; a new one answers 201.
	 */
	@Post(':sessionId/prompts')
	async prompt(
		@Req() request: AuthenticatedRequest,
		@Param('sessionId') sessionId: string,
		@Body() body: unknown,
		@Res({ passthrough: true }) response: StatusResponse,
	): Promise<Omit<PromptAccepted, 'created'>> {
		const { promptId, text, workspace } = (body ?? {}) as Record<string, unknown>;
		if (!isValidText(text))
			throw new BadRequestException('The prompt must be non-empty Unicode text without NUL.');
		if (workspace !== undefined && workspace !== 'none') {
			throw new BadRequestException('workspace can only be "none" for now.');
		}
		const accepted = await this.sessions.acceptPrompt(userOf(request), {
			sessionId: uuidV7(sessionId, 'sessionId'),
			promptId: uuidV7(promptId, 'promptId'),
			text,
			...(workspace === 'none' ? { workspace } : {}),
		});
		response.status(accepted.created ? 201 : 200);
		return {
			sessionId: accepted.sessionId,
			conversationId: accepted.conversationId,
			runId: accepted.runId,
		};
	}

	/** The events of the session's active conversation after the number given, in order. */
	@Get(':sessionId/events')
	events(
		@Req() request: AuthenticatedRequest,
		@Param('sessionId') sessionId: string,
		@Query('after') after: unknown,
		@Query('limit') limit: unknown,
		@Query('conversationId') conversationId: unknown,
	): Promise<EventPage> {
		const from = after === undefined ? 0 : wholeNumber(after, 'after');
		const size = limit === undefined ? undefined : wholeNumber(limit, 'limit');
		if (size !== undefined && (size < 1 || size > 200)) {
			throw new BadRequestException('limit must be between 1 and 200.');
		}
		return this.sessions.events(userOf(request), uuidV7(sessionId, 'sessionId'), {
			after: from,
			limit: size,
			conversationId:
				conversationId === undefined ? undefined : uuidV7(conversationId, 'conversationId'),
		});
	}
}
