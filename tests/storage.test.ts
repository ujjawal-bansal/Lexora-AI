import assert from 'node:assert/strict';
import { test } from 'node:test';
import { submitClassBatch, submitEssay } from '@/lib/server/ai/pipeline';

const sessionId = crypto.randomUUID();
const essayText = 'A student planted a tree in the school garden. '.repeat(6);
process.env.SUPABASE_URL = 'https://db.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-test-key';

test('missing database configuration returns a form error for both entry points', async (t) => {
	const url = process.env.SUPABASE_URL;
	delete process.env.SUPABASE_URL;
	t.after(() => { process.env.SUPABASE_URL = url; });
	t.mock.method(console, 'error', () => {});
	const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 400 }));
	const single = await submitEssay({ sessionId, essayText });
	const batch = await submitClassBatch({ sessionId, essays: [essayText, essayText] });
	assert.equal(single.ok, false);
	assert.equal(batch.ok, false);
	assert.match(single.errorMessage, /storage/i);
	assert.match(batch.errorMessage, /storage/i);
	assert.equal(fetch.mock.callCount(), 0);
});

for (const [status, code] of [[400, 'PGRST204'], [403, '42501'], [503, '']] as const) {
	test(`database error ${status} returns a safe message before grading or retrying a write`, async (t) => {
		const log = t.mock.method(console, 'error', () => {});
		const requests: Request[] = [];
		t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return Response.json({ code, message: 'private database details' }, { status });
		});
		const result = await submitEssay({ sessionId, essayText });
		assert.equal(result.ok, false);
		assert.equal(result.submissionId, null);
		assert.match(result.errorMessage, /storage/i);
		assert.doesNotMatch(JSON.stringify([result, log.mock.calls.map((c) => c.arguments)]), /private database details|fake-test-key|A student planted/);
		assert.equal(requests.length, 1);
		assert.equal(new URL(requests[0].url).pathname, '/rest/v1/submissions');
		assert.equal(Object.hasOwn(await requests[0].json(), 'class_id'), false);
	});
}

test('a class cannot silently lose an essay when the initial write fails', async (t) => {
	t.mock.method(console, 'error', () => {});
	t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.pathname === '/rest/v1/classes') return Response.json({ id: 'batch' });
		return Response.json({ message: 'storage unavailable' }, { status: 403 });
	});
	const result = await submitClassBatch({ sessionId, essays: [essayText, essayText] });
	assert.equal(result.ok, false);
	assert.match(result.errorMessage, /could not save 2 of 2 essays/);
});
