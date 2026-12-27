import assert from 'node:assert/strict';
import { test } from 'node:test';
import { submitClassBatch } from '@/lib/server/ai/pipeline';
import { validateEssayText } from '@/lib/server/ai/validate-essay';
import { isValidSessionId } from '@/lib/session-shared';

const words = (n: number) => 'word \t\n'.repeat(n);
for (const count of [0, 49, 50, 5000, 5001]) {
	test(`essay with ${count} words respects the inclusive 50–5,000 range`, () => {
		assert.equal(validateEssayText(words(count)).ok, count >= 50 && count <= 5000);
	});
}

test('empty whitespace is rejected', () => {
	assert.equal(validateEssayText(' \t\n ').ok, false);
});

for (const size of [1, 11]) {
	test(`rejects a batch of ${size} before creating a class`, async () => {
		const essays = Array<string>(size).fill(words(50));
		const result = await submitClassBatch({ sessionId: 'session', essays });
		assert.equal(result.ok, false);
	});
}

test('identifies an invalid essay before saving any part of a class batch', async () => {
	const result = await submitClassBatch({ sessionId: 'session', essays: [words(50), words(5001)] });
	assert.equal(result.ok, false);
	assert.match(result.errorMessage, /Essay 2.*too long/);
});

test('session validation accepts generated UUIDs and rejects malformed values', () => {
	assert.equal(isValidSessionId(crypto.randomUUID()), true);
	assert.equal(isValidSessionId('00000000-0000-0000-0000-000000000001'), false);
	assert.equal(isValidSessionId('invalid'), false);
});
