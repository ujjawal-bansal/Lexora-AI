import { createSupabaseServerClient } from '@/lib/server/db/client';
import { runStage1Grade } from './stage1-grade';
import { runStage2Questions } from './stage2-questions';
import { InvalidModelOutputError, PipelineStageError } from './client';
import { validateEssayText } from './validate-essay';

export type SubmitEssayResult =
	| { ok: true; submissionId: string }
	| { ok: false; submissionId: string | null; errorMessage: string };

// Keep database diagnostics server-side. Never log the submitted text or raw error payload.
function storageFailure(operation: string, status?: number, code?: string) {
	const safeCode = code && /^(?:PGRST[0-9A-Z]{3}|[0-9A-Z]{5})$/.test(code) ? code : undefined;
	console.error('[storage] Could not start grading', { operation, status, code: safeCode });

	let errorMessage = 'Essay storage is unavailable. Please try again later.';
	if (status === undefined) {
		errorMessage = 'Essay storage needs to be configured. Please contact the site owner.';
	} else if (status === 401 || status === 403) {
		errorMessage = 'Essay storage did not accept this submission. Please contact the site owner.';
	} else if (status === 0 || status >= 500) {
		errorMessage = 'Could not reach essay storage. Please try again later.';
	}
	return { ok: false, submissionId: null, errorMessage } as const;
}

function getSubmissionClient() {
	try {
		return createSupabaseServerClient();
	} catch {
		return null;
	}
}

// Retry only the failed generation. Neither the initial submission insert nor
// any completed stage should run twice.
async function generateWithOneRetry<T>(generate: () => Promise<T>): Promise<T> {
	try {
		return await generate();
	} catch (err) {
		if (!(err instanceof InvalidModelOutputError)) throw err;
		console.warn(`[${err.stage}] retrying once: ${err.message}`);
		return generate();
	}
}

/**
 * Runs Stage 1 (grade + extract mistakes) then Stage 2 (generate practice questions),
 * then writes mistakes, questions and the final status separately. If grading or
 * persistence fails, try to mark the submission as failed. Earlier writes can remain.
 */
export async function submitEssay(args: {
	sessionId: string;
	essayText: string;
	classId?: string;
}): Promise<SubmitEssayResult> {
	const validation = validateEssayText(args.essayText);
	if (!validation.ok) {
		return { ok: false, submissionId: null, errorMessage: validation.message };
	}

	const supabase = getSubmissionClient();
	if (!supabase) return storageFailure('initialize');

	const { data: submission, error: insertError, status } = await supabase
		.from('submissions')
		.insert({
			session_id: args.sessionId,
			essay_text: args.essayText,
			overall_feedback: null,
			status: 'pending',
			error_message: null,
			...(args.classId ? { class_id: args.classId } : {})
		})
		.select()
		.single();

	if (insertError || !submission) {
		return storageFailure('create submission', status, insertError?.code);
	}

	try {
		const { overallFeedback, mistakes } = await generateWithOneRetry(() => runStage1Grade(args.essayText));
		const questionDrafts = await generateWithOneRetry(() => runStage2Questions(args.essayText, mistakes));

		if (mistakes.length > 0) {
			const { error: mistakesError } = await supabase.from('mistakes').insert(
				mistakes.map((m) => ({
					submission_id: submission.id,
					category: m.category,
					quote: m.quote,
					explanation: m.explanation
				}))
			);
			if (mistakesError) {
				throw new Error(`Failed to persist mistakes: ${mistakesError.message}`);
			}
		}

		if (questionDrafts.length > 0) {
			const { error: questionsError } = await supabase.from('practice_questions').insert(
				questionDrafts.map((q) => ({
					submission_id: submission.id,
					category: q.category,
					question_type: q.question_type,
					prompt: q.prompt,
					choices: q.choices,
					correct_choice_index: q.correct_choice_index,
					model_answer_notes: q.model_answer_notes
				}))
			);
			if (questionsError) {
				throw new Error(`Failed to persist practice questions: ${questionsError.message}`);
			}
		}

		const { error: updateError } = await supabase
			.from('submissions')
			.update({ overall_feedback: overallFeedback, status: 'graded' })
			.eq('id', submission.id);

		if (updateError) {
			throw new Error(`Failed to finalize submission: ${updateError.message}`);
		}

		return { ok: true, submissionId: submission.id };
	} catch (err) {
		const errorMessage = toUserFacingErrorMessage(err);

		await supabase
			.from('submissions')
			.update({ status: 'failed', error_message: errorMessage })
			.eq('id', submission.id);

		return { ok: false, submissionId: submission.id, errorMessage };
	}
}

function toUserFacingErrorMessage(err: unknown): string {
	if (err instanceof PipelineStageError) {
		if (err instanceof InvalidModelOutputError) {
			console.error(`[${err.stage}] invalid response after retry: ${err.message}`);
		}
		const message = err.message.toLowerCase();
		if (message.includes('timed out')) {
			return 'AI service timed out. Please try again.';
		}
		if (message.includes('model is unavailable')) {
			return 'AI model is currently unavailable. Please try again in a moment.';
		}
		return 'AI service returned an unexpected response. Please try again.';
	}
	console.error('Unexpected pipeline error:', err);
	return 'Something went wrong while grading your essay. Please try again.';
}

export type SubmitClassBatchResult =
	| { ok: true; classId: string; submissionResults: SubmitEssayResult[] }
	| { ok: false; errorMessage: string };

/**
 * Creates a class batch and runs the per-essay pipeline (Stage 1 + 2) for every essay
 * in parallel via Promise.all. Each essay's pipeline failure/success is independent —
 * one essay failing does not block or fail the others, matching the per-submission
 * failure model already used for single-essay grading.
 */
export async function submitClassBatch(args: {
	sessionId: string;
	essays: string[];
	className?: string;
}): Promise<SubmitClassBatchResult> {
	if (args.essays.length < 2) {
		return { ok: false, errorMessage: 'Please provide at least 2 essays for class mode.' };
	}
	if (args.essays.length > 10) {
		return { ok: false, errorMessage: 'Class mode supports up to 10 essays at a time.' };
	}

	// A validation failure has no submission row and would disappear from the dashboard.
	for (const [index, essay] of args.essays.entries()) {
		const validation = validateEssayText(essay);
		if (!validation.ok) {
			return { ok: false, errorMessage: `Essay ${index + 1}: ${validation.message}` };
		}
	}

	const supabase = getSubmissionClient();
	if (!supabase) return storageFailure('initialize');

	const { data: classRow, error: classError, status } = await supabase
		.from('classes')
		.insert({ session_id: args.sessionId, name: args.className ?? null })
		.select()
		.single();

	if (classError || !classRow) {
		return storageFailure('create class', status, classError?.code);
	}

	const submissionResults = await Promise.all(
		args.essays.map((essayText) =>
			submitEssay({ sessionId: args.sessionId, essayText, classId: classRow.id })
		)
	);

	// Failed grading has a row on the dashboard. Failed initial writes do not.
	const missing = submissionResults.filter((result) => !result.submissionId).length;
	if (missing > 0) {
		return {
			ok: false,
			errorMessage: `Essay storage could not save ${missing} of ${args.essays.length} essays. Check your batch before retrying.`
		};
	}

	return { ok: true, classId: classRow.id, submissionResults };
}
