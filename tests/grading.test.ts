import assert from 'node:assert/strict';
import { after, beforeEach, mock, test } from 'node:test';
import { submitEssay } from '@/lib/server/ai/pipeline';
import { runStage1Grade } from '@/lib/server/ai/stage1-grade';
import { runStage2Questions } from '@/lib/server/ai/stage2-questions';
import { gradeMultipleChoiceAnswer, runStage3GradeAnswer } from '@/lib/server/ai/stage3-grade-answer';
import { runClassQuery } from '@/lib/server/ai/stage4-class-query';
import { MISTAKE_CATEGORIES } from '@/lib/types/db';

const excerpt = 'Birds fly fish swim.';
const essayText = excerpt + '\n\nThe café’s  lights flicker. ' + 'More details. '.repeat(24);
const feedback = 'Review your sentence boundaries.';
const valid = { category: 'run_on_sentence', quote: excerpt, explanation: 'Separate the clauses.' } as const;
const splice = { category: 'comma_splice', quote: 'Birds fly, fish swim.', explanation: 'Fix the comma splice.' } as const;
const mcq = {
	question_type: 'multiple_choice',
	prompt: 'Which punctuation separates these clauses?',
	choices: ['Comma', 'Period', 'Hyphen', 'Apostrophe'],
	correct_choice_index: 1
};
const grade = (...mistakes: unknown[]) => ({ overall_feedback: feedback, mistakes });

// Exercise the real SDKs, prompts, schemas and persistence code without network access.
process.env.GROQ_API_KEY = 'test';
process.env.GROQ_BASE_URL = 'https://groq.invalid';
process.env.SUPABASE_URL = 'https://db.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';

const replies: unknown[] = [];
const prompts: string[] = [];
const writes: { method: string; table: string; body: unknown }[] = [];

mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	const body = await request.json();
	if (url.hostname === 'groq.invalid') {
		prompts.push(body.messages[1].content);
		const reply = replies.shift();
		if (reply instanceof Response) return reply;
		const content = JSON.stringify(reply);
		return Response.json({ choices: [{ message: { content } }] });
	}
	assert.equal(url.hostname, 'db.invalid');
	const table = url.pathname.split('/').at(-1)!;
	writes.push({ method: request.method, table, body });
	if (table === 'submissions' && request.method === 'POST') {
		return Response.json({ id: 'submission' }, { status: 201 });
	}
	return new Response(null, { status: 204 });
});

// Rejected examples intentionally exercise the warning paths.
mock.method(console, 'warn', () => {});
beforeEach(() => {
	replies.length = prompts.length = writes.length = 0;
});
after(() => mock.restoreAll());

test('retains verbatim Unicode, repeated spaces and newlines across all eight categories', async () => {
	const mistakes = MISTAKE_CATEGORIES.map((category) => ({
		...valid, category, quote: 'swim.\n\nThe café’s  lights'
	}));
	replies.push(grade(...mistakes));
	assert.deepEqual(await runStage1Grade(essayText), { overallFeedback: feedback, mistakes });
});

test('rejects paraphrases, case, punctuation and spacing changes without modifying valid siblings', async () => {
	const altered = ['Fish can swim.', 'birds fly fish swim.', 'Birds fly fish swim!', 'café’s lights'];
	replies.push(grade(...altered.map((quote) => ({ ...valid, quote })), valid, { ...valid, category: 'other' }));
	assert.deepEqual((await runStage1Grade(essayText)).mistakes, [valid]);
});

test('blank, missing and non-text quotes cannot disqualify a valid sibling', async () => {
	const unusable = ['', '  ', '\n', undefined, null, 17];
	replies.push(grade(valid, ...unusable.map((quote) => ({ ...valid, quote }))));
	assert.deepEqual((await runStage1Grade(essayText)).mistakes, [valid]);
});

test('only verified mistakes reach practice generation and database writes', async () => {
	const invented = { category: 'weak_evidence', quote: 'Invented text', explanation: 'Invented reason' };
	replies.push(grade(invented, valid, { ...invented, category: valid.category }), {
		results: [{ category: valid.category, questions: [mcq] }]
	});
	assert.deepEqual(await submitEssay({ sessionId: 'session', essayText }), {
		ok: true, submissionId: 'submission'
	});
	assert.equal(prompts.length, 2);
	assert.ok(prompts[1].includes('Quote: "' + excerpt + '"'));
	assert.doesNotMatch(prompts[1], /Invented|weak_evidence/);
	assert.deepEqual(writes.filter((w) => w.table === 'mistakes'), [{
		method: 'POST', table: 'mistakes', body: [{ submission_id: 'submission', ...valid }]
	}]);
	assert.deepEqual(writes.find((w) => w.table === 'practice_questions')?.body, [
		{ submission_id: 'submission', category: valid.category, ...mcq, model_answer_notes: null }
	]);
});

for (const [scenario, mistakes] of [
	['rejecting all excerpts', [{ ...valid, quote: 'Never written.' }]],
	['reporting no issues', []]
] as const) {
	test(scenario + ' preserves feedback without requesting or saving practice', async () => {
		replies.push(grade(...mistakes));
		const result = await submitEssay({ sessionId: 'session', essayText });
		assert.equal(result.ok, true);
		assert.equal(prompts.length, 1);
		assert.deepEqual(writes.map((w) => [w.method, w.table]), [
			['POST', 'submissions'], ['PATCH', 'submissions']
		]);
		assert.deepEqual(writes[1].body, { overall_feedback: feedback, status: 'graded' });
	});
}

test('an invalid grading envelope fails after one retry without duplicating the submission', async (t) => {
	t.mock.method(console, 'error', () => {});
	replies.push({ mistakes: [valid] }, { mistakes: [valid] });
	const result = await submitEssay({ sessionId: 'session', essayText });
	assert.equal(result.ok, false);
	assert.equal(prompts.length, 2);
	assert.deepEqual(writes.map(w => w.method), ['POST', 'PATCH']);
	assert.deepEqual(writes.at(-1)?.body, {
		status: 'failed', error_message: 'AI service returned an unexpected response. Please try again.'
	});
});

test('provider JSON validation failures retry only grading and still require verbatim quotes', async () => {
	replies.push(
		Response.json({ error: { code: 'json_validate_failed' } }, { status: 400 }),
		grade({ ...valid, quote: 'Invented' }, valid),
		{ results: [{ category: valid.category, questions: [mcq] }] }
	);
	const result = await submitEssay({ sessionId: 'session', essayText });
	assert.equal(result.ok, true);
	assert.equal(prompts.length, 3);
	assert.equal(prompts[0], prompts[1]);
	assert.doesNotMatch(prompts[2], /Invented/);
	assert.deepEqual(writes.map(w => w.table), ['submissions', 'mistakes', 'practice_questions', 'submissions']);
	assert.deepEqual(writes[1].body, [{ submission_id: 'submission', ...valid }]);
});

test('authentication errors do not repeat the request or expose provider details', async (t) => {
	const log = t.mock.method(console, 'error', () => {});
	replies.push(Response.json({ error: { message: 'Private provider detail' } }, { status: 401 }));
	const result = await submitEssay({ sessionId: 'session', essayText });
	assert.equal(result.ok, false);
	assert.equal(prompts.length, 1);
	assert.doesNotMatch(JSON.stringify([result, writes.at(-1), log.mock.calls.map(c => c.arguments)]), /Private provider detail/);
});

test('comma-splice practice uses the verified passage and only one correct punctuation mark', async () => {
	replies.push(grade({ ...splice, quote: 'Invented, excerpt.' }, splice));
	const result = await submitEssay({ sessionId: 'session', essayText: splice.quote + ' ' + essayText });
	assert.equal(result.ok, true);
	assert.equal(prompts.length, 1);
	const rows = writes.find(w => w.table === 'practice_questions')?.body;
	assert.ok(Array.isArray(rows));
	assert.equal(rows.length, 1);
	const [q] = rows;
	assert.equal(q.category, 'comma_splice');
	assert.equal(q.question_type, 'multiple_choice');
	assert.ok(q.prompt.includes(splice.quote));
	assert.doesNotMatch(q.prompt, /Invented/);
	assert.match(q.prompt, /one sentence without adding a conjunction/);
	assert.equal(q.choices[q.correct_choice_index], 'A semicolon');
	assert.deepEqual([...q.choices].sort(), ['A hyphen', 'A period', 'A semicolon', 'An apostrophe']);
});

test('a mixed essay keeps one local comma-splice exercise and requests only other categories', async () => {
	replies.push({ results: [
		{ category: splice.category, questions: [mcq] },
		{ category: valid.category, questions: [mcq] }
	] });
	const questions = await runStage2Questions(splice.quote + ' ' + essayText, [splice, valid, splice]);
	assert.equal(prompts.length, 1);
	assert.doesNotMatch(prompts[0], /Category: comma_splice/);
	assert.deepEqual(questions.map(q => q.category).sort(), ['comma_splice', 'run_on_sentence']);
});

test('practice rejects blank, repeated and incomplete choices while keeping a valid question', async () => {
	replies.push({ results: [{ category: valid.category, questions: [
		{ ...mcq, choices: ['Comma', 'Period', 'Hyphen', '   '] },
		{ ...mcq, choices: ['Comma', 'Period', 'Hyphen', ' Period '] },
		{ ...mcq, choices: ['Comma', 'Period'] },
		mcq
	] }] });
	const questions = await runStage2Questions(essayText, [valid]);
	assert.deepEqual(questions.map(q => q.choices), [mcq.choices]);
});

test('a bad practice response retries only practice and saves one set of results', async () => {
	replies.push(grade(valid), { results: [] }, { results: [{ category: valid.category, questions: [mcq] }] });
	const result = await submitEssay({ sessionId: 'session', essayText });
	assert.equal(result.ok, true);
	assert.equal(prompts.length, 3);
	assert.equal(prompts[1], prompts[2]);
	assert.deepEqual(writes.map(w => w.table), ['submissions', 'mistakes', 'practice_questions', 'submissions']);
});

test('practice filters unrequested categories, bad answer indices and wrong question types', async () => {
	const short = { question_type: 'short_response', prompt: 'Support the claim.', model_answer_notes: 'Cite evidence.' };
	replies.push({ results: [
		{ category: 'logical_flow', questions: [short] },
		{ category: valid.category, questions: [short, { ...mcq, correct_choice_index: 4 }, mcq] },
		{ category: 'weak_evidence', questions: [short] }
	] });
	const questions = await runStage2Questions(essayText, [valid, { ...valid, category: 'weak_evidence' }]);
	assert.deepEqual(questions.map((q) => q.question_type), ['multiple_choice', 'short_response']);
});

test('persistently unusable practice fails before any mistakes are saved', async (t) => {
	t.mock.method(console, 'error', () => {});
	replies.push(grade(valid), { results: [] }, { results: [] });
	const result = await submitEssay({ sessionId: 'session', essayText });
	assert.equal(result.ok, false);
	assert.equal(prompts.length, 3);
	assert.deepEqual(writes.map((w) => w.table), ['submissions', 'submissions']);
});

test('multiple choice is graded locally, while short responses use the grading notes', async () => {
	assert.deepEqual(gradeMultipleChoiceAnswer(1, 1), { isCorrect: true });
	assert.deepEqual(gradeMultipleChoiceAnswer(1, 0), { isCorrect: false });
	assert.equal(prompts.length, 0);
	replies.push({ is_correct: true, feedback: 'Good example.' });
	const result = await runStage3GradeAnswer({
		prompt: 'Support the claim.', modelAnswerNotes: 'Cite a source.', answerText: 'A survey found...'
	});
	assert.deepEqual(result, { isCorrect: true, feedback: 'Good example.' });
	assert.ok(prompts[0].includes('Cite a source.'));
});

test('class queries use the summary and omit internal identifiers', async () => {
	replies.push({ answer: 'One run-on sentence.' });
	const result = await runClassQuery({
		classId: 'private-id', totalSubmissions: 1, gradedSubmissions: 1, totalMistakes: 1,
		categoryFrequency: [{ category: valid.category, label: 'Run-on sentence', count: 1, studentCount: 1 }],
		topExcerpts: [{ ...valid, occurrences: 1 }],
		students: [{ label: 'Student 1', submissionId: 'private-id', status: 'graded', mistakeCount: 1, topCategories: [valid.category] }]
	}, 'What should we review?');
	assert.equal(result, 'One run-on sentence.');
	assert.ok(prompts[0].includes(excerpt));
	assert.doesNotMatch(prompts[0], /private-id/);
});
