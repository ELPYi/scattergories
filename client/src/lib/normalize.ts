/**
 * Mirror of `normalizeAnswer` in server/src/utils.ts.
 *
 * IMPORTANT: this exists only to drive display hints (duplicate highlighting,
 * wrong-letter warnings). The server re-derives all of this independently and is
 * the sole authority on scoring, so the two drifting apart can at worst make a
 * hint slightly wrong - it can no longer change anyone's score. Votes are sent
 * as the player's raw intent; the server applies the blank/wrong-letter/
 * duplicate rules itself.
 */
export function normalizeAnswer(answer: string): string {
  return answer
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the answer is non-empty and does not begin with the round letter. */
export function isWrongLetter(answer: string, letter: string): boolean {
  const normalized = normalizeAnswer(answer);
  if (!normalized) return false;
  return !normalized.startsWith(normalizeAnswer(letter));
}
