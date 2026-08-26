// Unit checks for validation + scoring. Run: node server/test-scoring.mjs
// (requires `npx tsc -p server/tsconfig.json` first)
import { validateAnswers } from './dist/validation.js';
import { calculateRoundResults, sumRoundPoints } from './dist/scoring.js';
import { normalizeAnswer } from './dist/utils.js';

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

const NUM_CATS = 1;

// --- vote majority is measured against votes actually cast --------------------
console.log('\n[vote majority]');
{
  // Nobody voted (validation backstop fired, or everyone dropped). The old
  // formula used `totalPlayers - 1` as the denominator, so 0 accepts out of an
  // assumed 2 voters rejected every answer and zeroed the whole round.
  const answers = { a: { 0: 'Apple' }, b: { 0: 'Anchor' }, c: { 0: 'Atlas' } };
  const r = validateAnswers(answers, 'A', NUM_CATS, 'vote', {});
  check('no votes cast -> answers stand', r.a[0] === true && r.b[0] === true && r.c[0] === true,
    JSON.stringify(r));
}
{
  // One voter accepted, a second player never voted.
  const answers = { a: { 0: 'Apple' } };
  const voteState = { 0: { a: { b: true } } };
  const r = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  check('1 accept / 1 cast -> valid', r.a[0] === true, JSON.stringify(r));
}
{
  const answers = { a: { 0: 'Apple' } };
  const voteState = { 0: { a: { b: false, c: false } } };
  const r = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  check('0 accept / 2 cast -> invalid', r.a[0] === false, JSON.stringify(r));
}
{
  const answers = { a: { 0: 'Apple' } };
  const voteState = { 0: { a: { b: true, c: false } } };
  const r = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  check('split 1-1 -> invalid (needs a real majority)', r.a[0] === false, JSON.stringify(r));
}
{
  const answers = { a: { 0: 'Apple' } };
  const voteState = { 0: { a: { b: true, c: true, d: false } } };
  const r = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  check('2 accept / 3 cast -> valid', r.a[0] === true, JSON.stringify(r));
}
{
  // The wrong-letter rule stays absolute regardless of votes.
  const answers = { a: { 0: 'Banana' } };
  const voteState = { 0: { a: { b: true, c: true } } };
  const r = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  check('wrong letter rejected even if voted valid', r.a[0] === false, JSON.stringify(r));
}

// --- duplicates stay labelled as duplicates, not invalid ---------------------
console.log('\n[duplicate labelling]');
{
  const answers = { a: { 0: 'Apple' }, b: { 0: 'apple ' }, c: { 0: 'Anchor' } };
  // Client no longer votes duplicates down, so they arrive accepted.
  const voteState = { 0: { a: { b: true, c: true }, b: { a: true, c: true }, c: { a: true, b: true } } };
  const valid = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  const res = calculateRoundResults(answers, valid, NUM_CATS, { a: 'Ann', b: 'Bob', c: 'Cal' });
  const row = (pid) => res[0].find((x) => x.playerId === pid);

  check('duplicate is valid:true duplicate:true', row('a').valid === true && row('a').duplicate === true,
    JSON.stringify(row('a')));
  check('duplicate scores 0', row('a').points === 0 && row('b').points === 0);
  check('unique answer scores 1', row('c').points === 1 && row('c').duplicate === false);
  check('nickname carried on result row', row('a').nickname === 'Ann' && row('c').nickname === 'Cal');
  check('sumRoundPoints agrees', sumRoundPoints(res, 'c') === 1 && sumRoundPoints(res, 'a') === 0);
}
{
  // A rejected answer must still read as invalid, not as a duplicate.
  const answers = { a: { 0: 'Aaaaa' } };
  const voteState = { 0: { a: { b: false, c: false } } };
  const valid = validateAnswers(answers, 'A', NUM_CATS, 'vote', voteState);
  const res = calculateRoundResults(answers, valid, NUM_CATS, { a: 'Ann' });
  const row = res[0].find((x) => x.playerId === 'a');
  check('vote-rejected answer is invalid, not duplicate',
    row.valid === false && row.duplicate === false && row.points === 0, JSON.stringify(row));
}

// --- accents are folded, not deleted ----------------------------------------
console.log('\n[normalisation]');
{
  // The old /[^a-z0-9\s]/ filter deleted non-ASCII outright, so an accented
  // first letter was destroyed and the answer failed the starts-with rule.
  check('accented initial survives', normalizeAnswer('\u00c9mile') === 'emile',
    `got ${JSON.stringify(normalizeAnswer('\u00c9mile'))}`);
  check('accents folded mid-word', normalizeAnswer('caf\u00e9') === 'cafe',
    `got ${JSON.stringify(normalizeAnswer('caf\u00e9'))}`);
  check('punctuation still stripped', normalizeAnswer("O'Brien-Smith!") === 'obriensmith',
    `got ${JSON.stringify(normalizeAnswer("O'Brien-Smith!"))}`);
  check('whitespace collapsed and trimmed', normalizeAnswer('  New   York  ') === 'new york',
    `got ${JSON.stringify(normalizeAnswer('  New   York  '))}`);
  check('digits kept', normalizeAnswer('Apollo 11') === 'apollo 11');
  check('empty stays empty', normalizeAnswer('   !!!  ') === '');

  // End to end: an accented answer now passes the letter rule and scores.
  const answers = { a: { 0: '\u00c9mile' } };
  const valid = validateAnswers(answers, 'E', 1, 'auto');
  const res = calculateRoundResults(answers, valid, 1, { a: 'Ann' });
  check('accented answer scores under its real letter',
    valid.a[0] === true && res[0][0].points === 1, JSON.stringify(res[0][0]));

  // Accent-only differences count as the same answer for duplicates.
  const dup = { a: { 0: 'caf\u00e9' }, b: { 0: 'Cafe' } };
  const dupValid = validateAnswers(dup, 'C', 1, 'auto');
  const dupRes = calculateRoundResults(dup, dupValid, 1, { a: 'Ann', b: 'Bob' });
  check('accent variants detected as duplicates',
    dupRes[0].every((r) => r.duplicate === true && r.points === 0), JSON.stringify(dupRes[0]));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
