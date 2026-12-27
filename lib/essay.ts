export const MIN_WORD_COUNT = 50;
export const MAX_WORD_COUNT = 5000;

export function countWords(text: string): number {
	const trimmed = text.trim();
	return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}
