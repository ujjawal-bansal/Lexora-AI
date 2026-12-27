import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getPracticeQuestionForSession } from '@/lib/server/db/queries';

process.env.SUPABASE_URL = 'https://db.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';

for (const [session, status, allowed] of [
	['owner', 'graded', true],
	['different', 'graded', false],
	['owner', 'pending', false],
	['owner', 'failed', false]
] as const) {
	test(`practice question access for ${session} session on a ${status} essay`, async (t) => {
		const question = { id: 'question', submission_id: 'essay' };
		const calls: URL[] = [];
		t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : input);
			calls.push(url);
			if (url.pathname.endsWith('/practice_questions')) return Response.json([question]);
			return Response.json(url.searchParams.get('session_id') === 'eq.owner' ? [{ status }] : []);
		});

		const result = await getPracticeQuestionForSession('question', session);
		assert.deepEqual(result, allowed ? question : null);
		assert.equal(calls[0].searchParams.get('id'), 'eq.question');
		assert.equal(calls[1].searchParams.get('id'), 'eq.essay');
		assert.equal(calls[1].searchParams.get('session_id'), 'eq.' + session);
	});
}
