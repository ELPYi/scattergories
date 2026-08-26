// Integration check for the reconnect race + player-identity fixes.
// Run: node server/dist/index.js  (in another shell), then: node server/test-reconnect.mjs
import { io } from 'socket.io-client';

const URL = process.env.URL || 'http://localhost:3001';
const mk = () => io(URL, { transports: ['websocket'], forceNew: true, reconnection: false });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rpc = (s, ev, data) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout on ${ev}`)), 8000);
    s.emit(ev, data, (r) => { clearTimeout(t); res(r); });
  });
const once = (s, ev, ms = 20000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`no ${ev}`)), ms);
    s.once(ev, (d) => { clearTimeout(t); res(d); });
  });
const ready = (s) => new Promise((r) => s.on('connect', r));

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};

// ---------------------------------------------------------------- test 1
// The reported bug: client reconnects with a new socket BEFORE the server has
// noticed the old one died. The old socket here is still fully alive, which is
// the strongest form of the race.
async function testRejoinRace() {
  console.log('\n[1] rejoin while server still thinks the player is connected');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });
  check('create returns a token', typeof a.token === 'string' && a.token.length > 0);

  const p2 = mk(); await ready(p2);
  const b = await rpc(p2, 'room:join', { code: a.room.code, nickname: 'Bob' });
  check('join ok', b.ok === true, JSON.stringify(b));

  // Brand-new socket, old one never dropped.
  const p2b = mk(); await ready(p2b);
  const r = await rpc(p2b, 'room:rejoin', { code: a.room.code, token: b.token });
  check('rejoin succeeds despite stale live socket', r.ok === true, JSON.stringify(r));
  check('rejoin preserves stable playerId', r.ok && r.playerId === b.playerId);

  // Wrong token must be rejected, and marked fatal.
  const bad = mk(); await ready(bad);
  const rb = await rpc(bad, 'room:rejoin', { code: a.room.code, token: 'not-a-token' });
  check('bad token rejected as fatal', rb.ok === false && rb.fatal === true, JSON.stringify(rb));
  bad.close();

  // Nickname alone must no longer grant a seat.
  const thief = mk(); await ready(thief);
  const rt = await rpc(thief, 'room:rejoin', { code: a.room.code, nickname: 'Bob' });
  check('nickname-only rejoin refused (no seat hijack)', rt.ok === false, JSON.stringify(rt));
  thief.close();

  [host, p2, p2b].forEach((s) => s.close());
  return true;
}

// ---------------------------------------------------------------- test 2
// A player who reconnects mid-round must still be credited for their answers.
// Previously answers were filed under socket.id while scoring looked up
// player.id, so a reconnected player silently scored zero.
async function testReconnectedPlayerScores() {
  console.log('\n[2] reconnected player still scores');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });
  await rpc(host, 'room:update-settings', {
    settings: { numRounds: 1, numCategories: 3, timerSeconds: 30, validationMode: 'auto' },
  });

  const p2 = mk(); await ready(p2);
  const b = await rpc(p2, 'room:join', { code: a.room.code, nickname: 'Bob' });

  const playing = once(host, 'game:playing');
  await rpc(host, 'game:start', {});
  await playing;

  // Bob reconnects on a fresh socket, then submits.
  p2.close();
  await wait(200);
  const p2b = mk(); await ready(p2b);
  const rj = await rpc(p2b, 'room:rejoin', { code: a.room.code, token: b.token });
  check('mid-round rejoin ok', rj.ok === true, JSON.stringify(rj));

  const final = once(host, 'game:final-results');
  await rpc(host, 'game:submit-answers', { answers: { 0: 'Apple', 1: 'Avocado', 2: 'Austria' } });
  await rpc(p2b, 'game:submit-answers', { answers: { 0: 'Banana', 1: 'Blueberry', 2: 'Brazil' } });
  const res = await final;

  const bob = res.players.find((p) => p.id === b.playerId);
  check('reconnected player is in results', !!bob);
  // Letter is random, so we assert on identity/credit plumbing, not the score.
  const scored = res.players.map((p) => `${p.nickname}=${p.roundScore}`).join(' ');
  const answersCounted = Object.values(res.roundResults).some((cat) =>
    cat.some((r) => r.playerId === b.playerId && r.answer)
  );
  check('reconnected player answers reached scoring', answersCounted, `(${scored})`);

  [host, p2b].forEach((s) => s.close());
}

// ---------------------------------------------------------------- test 3
// VALIDATION used to hang forever if the last player we were waiting on
// dropped, because completion was only re-checked when a vote arrived.
async function testValidationDoesNotHang() {
  console.log('\n[3] validation advances when the awaited voter drops');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });
  await rpc(host, 'room:update-settings', {
    settings: { numRounds: 1, numCategories: 3, timerSeconds: 30, validationMode: 'vote' },
  });

  const p2 = mk(); await ready(p2);
  await rpc(p2, 'room:join', { code: a.room.code, nickname: 'Bob' });

  const playing = once(host, 'game:playing');
  await rpc(host, 'game:start', {});
  await playing;

  const validation = once(host, 'game:validation-start');
  await rpc(host, 'game:submit-answers', { answers: { 0: 'Apple' } });
  await rpc(p2, 'game:submit-answers', { answers: { 0: 'Banana' } });
  await validation;

  // Host votes; Bob never does and then leaves for good.
  const final = once(host, 'game:final-results', 15000);
  await rpc(host, 'game:vote', { votes: { 0: {} } });
  p2.emit('room:leave');

  let advanced = true;
  try { await final; } catch { advanced = false; }
  check('round finished instead of hanging', advanced);

  [host, p2].forEach((s) => s.close());
}

// ---------------------------------------------------------------- test 4
async function testSettingsLockedMidGame() {
  console.log('\n[4] settings locked once the game starts');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });
  const p2 = mk(); await ready(p2);
  await rpc(p2, 'room:join', { code: a.room.code, nickname: 'Bob' });

  const playing = once(host, 'game:playing');
  await rpc(host, 'game:start', {});
  await playing;

  const r = await rpc(host, 'room:update-settings', { settings: { numCategories: 16 } });
  check('mid-game settings change refused', r.ok === false, JSON.stringify(r));

  [host, p2].forEach((s) => s.close());
}

// ---------------------------------------------------------------- test 5
// The host dropping used to leave the room host-less for the whole 30s grace
// period, and only the host can advance a round.
async function testHostHandover() {
  console.log('\n[5] host role transfers the moment the host drops');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });
  const p2 = mk(); await ready(p2);
  const b = await rpc(p2, 'room:join', { code: a.room.code, nickname: 'Bob' });
  check('Bob starts as non-host', b.room.players.find((p) => p.id === b.playerId).isHost === false);

  const seen = once(p2, 'room:player-disconnected');
  host.close();
  const evt = await seen;
  const bob = evt.players.find((p) => p.id === b.playerId);
  check('Bob is host immediately after the host drops', bob?.isHost === true,
    JSON.stringify(evt.players));

  p2.close();
}

// ---------------------------------------------------------------- test 6
// One ballot per player per round: a reconnect must not re-open voting.
async function testNoDoubleVote() {
  console.log('\n[6] second ballot from the same player is ignored');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });
  await rpc(host, 'room:update-settings', {
    settings: { numRounds: 1, numCategories: 1, timerSeconds: 30, validationMode: 'vote' },
  });
  const p2 = mk(); await ready(p2);
  const b = await rpc(p2, 'room:join', { code: a.room.code, nickname: 'Bob' });
  const p3 = mk(); await ready(p3);
  await rpc(p3, 'room:join', { code: a.room.code, nickname: 'Cal' });

  const playing = once(host, 'game:playing');
  await rpc(host, 'game:start', {});
  await playing;

  const validation = once(host, 'game:validation-start');
  await rpc(host, 'game:submit-answers', { answers: { 0: 'Apple' } });
  await rpc(p2, 'game:submit-answers', { answers: { 0: 'Anchor' } });
  await rpc(p3, 'game:submit-answers', { answers: { 0: 'Atlas' } });
  await validation;

  const firstVoted = once(host, 'game:player-voted');
  await rpc(host, 'game:vote', { votes: { 0: {} } });
  const after1 = await firstVoted;
  check('one ballot counted', after1.votedCount === 1, JSON.stringify(after1));

  // Same player votes again - must not advance the counter.
  await rpc(host, 'game:vote', { votes: { 0: {} } });
  await wait(300);
  const secondVoted = once(p3, 'game:player-voted');
  await rpc(p2, 'game:vote', { votes: { 0: {} } });
  const after2 = await secondVoted;
  check('duplicate ballot ignored, next player counted', after2.votedCount === 2,
    JSON.stringify(after2));

  // Reconnecting mid-validation reports that we already voted.
  const hostB = mk(); await ready(hostB);
  const rj = await rpc(hostB, 'room:rejoin', { code: a.room.code, token: a.token });
  check('rejoin reports hasVoted', rj.ok === true && rj.room.hasVoted === true,
    JSON.stringify({ ok: rj.ok, hasVoted: rj.room?.hasVoted }));
  check('rejoin reports hasSubmitted', rj.room.hasSubmitted === true);

  [host, hostB, p2, p3].forEach((s) => s.close());
  void b;
}

// ---------------------------------------------------------------- test 7
// The limiter must drop excess packets without disconnecting anyone.
async function testRateLimitDoesNotKick() {
  console.log('\n[7] rate limiter drops packets but never kicks');
  const host = mk(); await ready(host);
  const a = await rpc(host, 'room:create', { nickname: 'Host' });

  // Well past the 60/10s budget.
  for (let i = 0; i < 120; i++) host.emit('room:update-settings', { settings: { numRounds: 3 } });
  await wait(800);
  check('socket still connected after a burst', host.connected === true);

  // And still usable once the window rolls over.
  await wait(10_000);
  const r = await rpc(host, 'room:update-settings', { settings: { numRounds: 5 } });
  check('accepted again after the window resets', r.ok === true, JSON.stringify(r));
  void a;
  host.close();
}

(async () => {
  try {
    await testRejoinRace();
    await testReconnectedPlayerScores();
    await testValidationDoesNotHang();
    await testSettingsLockedMidGame();
    await testHostHandover();
    await testNoDoubleVote();
    await testRateLimitDoesNotKick();
  } catch (e) {
    fail++;
    console.log('\nERROR', e.message);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
