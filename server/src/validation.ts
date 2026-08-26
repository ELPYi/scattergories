import { ValidationMode, RoundAnswers, VoteState } from './types';
import { normalizeAnswer } from './utils';

export function validateAnswers(
  answers: RoundAnswers,
  letter: string,
  numCategories: number,
  mode: ValidationMode,
  voteState?: VoteState
): { [playerId: string]: { [catIndex: number]: boolean } } {
  const results: { [playerId: string]: { [catIndex: number]: boolean } } = {};
  const lowerLetter = letter.toLowerCase();

  for (const playerId of Object.keys(answers)) {
    results[playerId] = {};
    for (let i = 0; i < numCategories; i++) {
      const answer = answers[playerId]?.[i] || '';
      const normalized = normalizeAnswer(answer);

      if (!normalized) {
        results[playerId][i] = false;
        continue;
      }

      // Hard rule: answer must start with the round letter regardless of mode
      if (!normalized.startsWith(lowerLetter)) {
        results[playerId][i] = false;
        continue;
      }

      switch (mode) {
        case 'auto':
          results[playerId][i] = true;
          break;

        case 'vote': {
          const cast = Object.values(voteState?.[i]?.[playerId] ?? {});
          // Majority of the votes actually cast. Measuring against the
          // theoretical voter count instead would reject perfectly good answers
          // whenever someone never voted - a mid-validation disconnect, or the
          // validation backstop firing - silently zeroing the round.
          const accepted = cast.filter(Boolean).length;
          results[playerId][i] = cast.length === 0 || accepted * 2 > cast.length;
          break;
        }
      }
    }
  }

  return results;
}
