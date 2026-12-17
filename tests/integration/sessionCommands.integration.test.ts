import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestApp, type TestApp } from '../support/testApp.ts';

describe('session commands', () => {
	let test: TestApp;
	let headers: Record<string, string>;
	let sessionId: string;

	beforeAll(async () => {
		test = await startTestApp();
	});

	afterAll(async () => {
		await test.close();
	});

	beforeEach(async () => {
		({ headers } = await test.user());
		sessionId = uuidv7();
	});

	function request(method: string, suffix = '', body?: unknown, as = headers): Promise<Response> {
		return fetch(`${test.url}/sessions/${sessionId}${suffix}`, {
			method,
			headers: as,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	async function send(text = 'First', as = headers) {
		const response = await request(
			'POST',
			'/prompts',
			{ promptId: uuidv7(), text, workspace: 'none' },
			as,
		);
		expect(response.status).toBe(201);
		return (await response.json()) as { runId: string; conversationId: string };
	}

	// Until there is an executor, end the run as it would.
	async function finish(runId: string) {
		await test.database.query(
			"UPDATE runs SET state = 'completed', ended_at = now() WHERE id = $1",
			[runId],
		);
	}

	it('opens the current run and keeps the chosen title across subsequent prompts', async () => {
		const first = await send();
		await expect((await request('GET')).json()).resolves.toMatchObject({
			id: sessionId,
			title: 'First',
			workspace: 'none',
			conversationId: first.conversationId,
			activeRun: { id: first.runId, state: 'setting_up' },
		});
		const renamed = await request('PATCH', '', { title: '  My\r\n\t  project  ' });
		expect(renamed.status).toBe(200);
		await expect(renamed.json()).resolves.toMatchObject({ id: sessionId, title: 'My project' });
		await finish(first.runId);
		await send('Another title?');
		await expect((await request('GET')).json()).resolves.toMatchObject({ title: 'My project' });
		const { rows } = await test.database.query(
			'SELECT title_set_by_user FROM sessions WHERE id = $1',
			[sessionId],
		);
		expect(rows).toEqual([{ title_set_by_user: true }]);
	});

	it('uses the same single-line limit for default and user titles', async () => {
		const prefix = 'a'.repeat(58) + '🚀';
		const long = '  ' + prefix + '\nmore  ';
		await send(long);
		await expect((await request('GET')).json()).resolves.toMatchObject({ title: prefix + '…' });
		const exact = prefix + 'b';
		await expect((await request('PATCH', '', { title: exact })).json()).resolves.toMatchObject({
			title: exact,
		});
		const renamed = await request('PATCH', '', { title: long });
		expect(renamed.status).toBe(200);
		await expect(renamed.json()).resolves.toMatchObject({ title: prefix + '…' });
		await expect((await request('GET')).json()).resolves.toMatchObject({ title: prefix + '…' });
	});

	it.each(['a\0b', '\ud800', '\udfff'])(
		'rejects invalid prompt text %j before creating the session',
		async text => {
			const body = { promptId: uuidv7(), text, workspace: 'none' };
			expect((await request('POST', '/prompts', body)).status).toBe(400);
			expect((await request('GET')).status).toBe(404);
			expect((await request('POST', '/prompts', { ...body, text: 'valid' })).status).toBe(201);
		},
	);

	it('rejects invalid titles, ids and page parameters', async () => {
		await send();
		for (const title of [null, 42, '  ', 'a\0b', '\ud800', '\udfff']) {
			expect((await request('PATCH', '', { title })).status).toBe(400);
		}
		expect((await request('POST', '/clear', {})).status).toBe(400);
		for (const query of [
			'after=-1',
			'after=1.5',
			'after=9007199254740992',
			'limit=0',
			'limit=201',
			'limit=1&limit=2',
			'conversationId=bad',
		]) {
			expect((await request('GET', '/events?' + query)).status).toBe(400);
		}
		await expect((await request('GET')).json()).resolves.toMatchObject({ title: 'First' });
		sessionId = 'bad';
		expect((await request('GET')).status).toBe(400);
		expect((await request('DELETE')).status).toBe(400);
	});

	it('pages by event number without dropping the lookahead or changing unpaged responses', async () => {
		const { runId, conversationId } = await send();
		await finish(runId);
		await finish((await send('Second')).runId);
		await send('Third');
		const page = async (after: number) =>
			(
				await request(
					'GET',
					`/events?limit=2&after=${String(after)}&conversationId=${conversationId}`,
				)
			).json();
		await expect(page(0)).resolves.toMatchObject({
			conversationId,
			events: [{ number: 1 }, { number: 2 }],
			hasMore: true,
		});
		await expect(page(2)).resolves.toMatchObject({
			conversationId,
			events: [{ number: 3 }],
			hasMore: false,
		});
		await expect(page(3)).resolves.toEqual({ conversationId, events: [], hasMore: false });
		const all: unknown = await (await request('GET', '/events')).json();
		expect(all).toMatchObject({
			conversationId,
			events: [{ number: 1 }, { number: 2 }, { number: 3 }],
		});
		expect(all).not.toHaveProperty('hasMore');
	});

	it('refuses clear and delete until the run actually ends', async () => {
		const { runId, conversationId } = await send();
		for (const state of ['setting_up', 'running', 'waiting_for_input', 'cancelling']) {
			await test.database.query('UPDATE runs SET state = $1 WHERE id = $2', [state, runId]);
			expect((await request('POST', '/clear', { conversationId })).status).toBe(409);
			expect((await request('DELETE')).status).toBe(409);
			await expect((await request('GET')).json()).resolves.toMatchObject({
				conversationId,
				activeRun: { id: runId, state },
			});
		}
	});

	it('archives once across two clears, rejects an old cursor and restarts numbering', async () => {
		const { runId, conversationId } = await send();
		await finish(runId);
		await request('PATCH', '', { title: 'Shared title' });
		const clear = () => request('POST', '/clear', { conversationId });
		const pair = await Promise.all([clear(), clear()]);
		expect(pair.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
		const opened = (await (await request('GET')).json()) as { conversationId: string };
		expect(opened).toMatchObject({
			id: sessionId,
			title: 'Shared title',
			workspace: 'none',
			activeRun: null,
		});
		expect(opened.conversationId).not.toBe(conversationId);
		await expect(pair.find(r => r.ok)?.json()).resolves.toEqual({
			conversationId: opened.conversationId,
		});
		await expect((await request('GET', '/events')).json()).resolves.toEqual({
			conversationId: opened.conversationId,
			events: [],
		});
		const old = await request('GET', `/events?after=1&conversationId=${conversationId}`);
		expect(old.status).toBe(409);
		const { rows } = await test.database.query(
			'SELECT e.number FROM events e JOIN conversations c ON c.id = e.conversation_id WHERE c.id = $1 AND c.archived_at IS NOT NULL',
			[conversationId],
		);
		expect(rows).toHaveLength(1);
		const next = await send('Start over');
		expect(next.conversationId).toBe(opened.conversationId);
		await expect((await request('GET', '/events')).json()).resolves.toMatchObject({
			events: [{ number: 1, payload: { text: 'Start over' } }],
		});
	});

	it('hides a deleted session and rejects new prompts without losing the original acknowledgement', async () => {
		const body = { promptId: uuidv7(), text: 'First', workspace: 'none' };
		const accepted = (await (await request('POST', '/prompts', body)).json()) as {
			runId: string;
			conversationId: string;
		};
		await finish(accepted.runId);
		expect((await request('DELETE')).status).toBe(204);
		expect((await request('DELETE')).status).toBe(404);
		await expect((await fetch(`${test.url}/sessions`, { headers })).json()).resolves.toEqual([]);
		expect((await request('GET')).status).toBe(404);
		expect((await request('GET', '/events')).status).toBe(404);
		expect((await request('PATCH', '', { title: 'Renamed' })).status).toBe(404);
		expect(
			(await request('POST', '/clear', { conversationId: accepted.conversationId })).status,
		).toBe(404);
		expect((await request('POST', '/prompts', { ...body, promptId: uuidv7() })).status).toBe(410);
		const retry = await request('POST', '/prompts', body);
		expect(retry.status).toBe(200);
		await expect(retry.json()).resolves.toEqual(accepted);
		expect((await request('GET')).status).toBe(404);
	});

	it('isolates owners even when both use the same session id', async () => {
		const other = await test.user();
		const mine = await send();
		await finish(mine.runId);
		expect((await request('GET', '', undefined, other.headers)).status).toBe(404);
		expect((await request('DELETE', '', undefined, other.headers)).status).toBe(404);
		expect((await request('PATCH', '', { title: 'Other' }, other.headers)).status).toBe(404);
		expect(
			(await request('POST', '/clear', { conversationId: mine.conversationId }, other.headers))
				.status,
		).toBe(404);
		const theirs = await send('Theirs', other.headers);
		await request('PATCH', '', { title: 'Mine' });
		expect((await request('POST', '/clear', { conversationId: mine.conversationId })).status).toBe(
			200,
		);
		expect((await request('DELETE')).status).toBe(204);
		await expect(
			(await request('GET', '', undefined, other.headers)).json(),
		).resolves.toMatchObject({ title: 'Theirs', conversationId: theirs.conversationId });
	});

	it('keeps a prompt racing a clear in the active conversation', async () => {
		const { runId, conversationId } = await send();
		await finish(runId);
		const [clear, next] = await Promise.all([
			request('POST', '/clear', { conversationId }),
			send('Next'),
		]);
		if (clear.status === 200) {
			expect(next.conversationId).not.toBe(conversationId);
			await expect(clear.json()).resolves.toEqual({ conversationId: next.conversationId });
		} else {
			expect(clear.status).toBe(409);
			expect(next.conversationId).toBe(conversationId);
		}
		await expect((await request('GET')).json()).resolves.toMatchObject({
			conversationId: next.conversationId,
			activeRun: { id: next.runId },
		});
	});

	it('never deletes a session with a concurrently accepted run', async () => {
		const { runId } = await send();
		await finish(runId);
		const [remove, next] = await Promise.all([
			request('DELETE'),
			request('POST', '/prompts', { promptId: uuidv7(), text: 'Next', workspace: 'none' }),
		]);
		if (remove.status === 204) {
			expect(next.status).toBe(410);
			expect((await request('GET')).status).toBe(404);
		} else {
			expect(remove.status).toBe(409);
			expect(next.status).toBe(201);
			const accepted = (await next.json()) as { runId: string };
			await expect((await request('GET')).json()).resolves.toMatchObject({
				activeRun: { id: accepted.runId },
			});
		}
	});

	it('accepts concurrent copies of a first prompt only once', async () => {
		const body = { promptId: uuidv7(), text: 'First', workspace: 'none' };
		const results = await Promise.all([
			request('POST', '/prompts', body),
			request('POST', '/prompts', body),
		]);
		expect(results.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 201]);
		const [first, second] = await Promise.all(results.map(r => r.json()));
		expect(first).toEqual(second);
		await expect((await request('GET', '/events')).json()).resolves.toMatchObject({
			events: [{ number: 1 }],
		});
	});
});
