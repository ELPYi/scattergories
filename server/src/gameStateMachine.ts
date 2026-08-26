import { Server } from 'socket.io';
import { Room } from './types';
import { pickLetter } from './letterPool';
import { pickCategories } from './categories';
import { validateAnswers } from './validation';
import { calculateRoundResults, sumRoundPoints } from './scoring';
import { touchRoom } from './roomManager';

const LETTER_REVEAL_MS = 4500; // roll animation + pause
const COLLECT_GRACE_MS = 2000; // wait for in-flight auto-submits
// Backstop so a player who never votes (and never drops) cannot wedge the room.
const VALIDATION_MAX_MS = 5 * 60_000;

function setPhaseTimeout(room: Room, fn: () => void, ms: number): void {
  if (room.phaseTimeoutId) clearTimeout(room.phaseTimeoutId);
  room.phaseTimeoutId = setTimeout(() => {
    room.phaseTimeoutId = null;
    if (room.closed) return;
    fn();
  }, ms);
}

/** Players we are still willing to wait on. */
function activePlayerIds(room: Room): string[] {
  return room.players.filter((p) => p.connected).map((p) => p.id);
}

export function startRound(io: Server, room: Room): void {
  room.currentRound++;
  room.phase = 'ROUND_START';
  room.roundAnswers = {};
  room.submittedPlayers = new Set();
  room.voteState = {};
  room.votedPlayers = new Set();
  room.roundResults = {};
  touchRoom(room);

  // Pick letter and categories
  const letter = pickLetter(room.usedLetters);
  room.usedLetters.push(letter);
  room.currentLetter = letter;
  room.currentCategories = pickCategories(room.settings.numCategories);

  // Broadcast round start
  io.to(room.code).emit('game:round-start', {
    round: room.currentRound,
    totalRounds: room.settings.numRounds,
    letter: room.currentLetter,
    categories: room.currentCategories,
  });

  // After a brief letter-reveal delay, transition to PLAYING
  setPhaseTimeout(room, () => {
    room.phase = 'PLAYING';
    const timerMs = room.settings.timerSeconds * 1000;
    room.timerEndsAt = Date.now() + timerMs;

    io.to(room.code).emit('game:playing', {
      timerEndsAt: room.timerEndsAt,
    });

    // Server-side timer for expiration
    if (room.timerId) clearTimeout(room.timerId);
    room.timerId = setTimeout(() => {
      room.timerId = null;
      if (room.closed) return;
      handleTimeUp(io, room);
    }, timerMs);
  }, LETTER_REVEAL_MS);
}

export function handlePlayerSubmit(
  io: Server,
  room: Room,
  playerId: string,
  answers: { [catIndex: number]: string }
): void {
  // Accept answers during PLAYING or COLLECTING (grace period after time-up)
  if (room.phase !== 'PLAYING' && room.phase !== 'COLLECTING') return;

  room.roundAnswers[playerId] = answers;
  room.submittedPlayers.add(playerId);
  touchRoom(room);

  io.to(room.code).emit('game:player-submitted', {
    playerId,
    submittedCount: room.submittedPlayers.size,
    totalPlayers: activePlayerIds(room).length,
  });

  // If everyone submitted early during PLAYING, skip straight to processing
  if (room.phase === 'PLAYING' && allSubmitted(room)) {
    beginCollecting(io, room, 0);
  }
}

function allSubmitted(room: Room): boolean {
  const active = activePlayerIds(room);
  return active.length > 0 && active.every((id) => room.submittedPlayers.has(id));
}

function allVoted(room: Room): boolean {
  const active = activePlayerIds(room);
  return active.length > 0 && active.every((id) => room.votedPlayers.has(id));
}

/**
 * Re-evaluates whether the current phase can advance. Called whenever the set of
 * players changes, since a disconnect or leave can be the event that satisfies
 * the "everyone has submitted/voted" condition — without this, VALIDATION hangs
 * forever when the last player we were waiting on drops.
 */
export function checkPhaseCompletion(io: Server, room: Room): void {
  if (room.closed) return;

  if (room.phase === 'PLAYING' && allSubmitted(room)) {
    beginCollecting(io, room, 0);
    return;
  }

  if (room.phase === 'VALIDATION' && allVoted(room)) {
    finishRound(io, room);
    return;
  }

  // Everyone who could act is gone — stop the round rather than stall.
  if (activePlayerIds(room).length === 0) return;
}

function beginCollecting(io: Server, room: Room, graceMs: number): void {
  if (room.timerId) {
    clearTimeout(room.timerId);
    room.timerId = null;
  }
  room.timerEndsAt = null;
  room.phase = 'COLLECTING';

  // Tell clients time is up - they should auto-submit now
  io.to(room.code).emit('game:time-up');

  if (graceMs <= 0) {
    processRound(io, room);
    return;
  }
  setPhaseTimeout(room, () => processRound(io, room), graceMs);
}

function handleTimeUp(io: Server, room: Room): void {
  if (room.phase !== 'PLAYING') return;
  // Enter grace period to collect auto-submitted answers
  beginCollecting(io, room, COLLECT_GRACE_MS);
}

function processRound(io: Server, room: Room): void {
  if (room.closed) return;
  if (room.settings.validationMode === 'vote') {
    startValidation(io, room);
  } else {
    finishRound(io, room);
  }
}

function startValidation(io: Server, room: Room): void {
  room.phase = 'VALIDATION';
  room.voteState = {};
  room.votedPlayers = new Set();

  // Send all answers to clients for voting
  const answersForVoting: {
    [playerId: string]: { nickname: string; answers: { [catIndex: number]: string } };
  } = {};

  for (const player of room.players) {
    if (room.roundAnswers[player.id]) {
      answersForVoting[player.id] = {
        nickname: player.nickname,
        answers: room.roundAnswers[player.id],
      };
    }
  }

  io.to(room.code).emit('game:validation-start', {
    answers: answersForVoting,
    categories: room.currentCategories,
    letter: room.currentLetter,
  });

  setPhaseTimeout(room, () => {
    if (room.phase === 'VALIDATION') finishRound(io, room);
  }, VALIDATION_MAX_MS);
}

export function handleVote(
  io: Server,
  room: Room,
  voterId: string,
  votes: { [catIndex: number]: { [playerId: string]: boolean } }
): void {
  if (room.phase !== 'VALIDATION') return;
  // A reconnect resets the client's local "submitted" flag, which previously let
  // a player re-open the ballot and overwrite their own votes. First vote wins.
  if (room.votedPlayers.has(voterId)) return;

  // Store votes
  for (const catIdx of Object.keys(votes)) {
    const catIndex = Number(catIdx);
    if (!Number.isInteger(catIndex) || catIndex < 0 || catIndex >= room.settings.numCategories) continue;
    if (!room.voteState[catIndex]) room.voteState[catIndex] = {};
    for (const playerId of Object.keys(votes[catIndex])) {
      if (playerId === voterId) continue; // Can't vote on own answers
      if (!room.roundAnswers[playerId]) continue; // Not a real answer in this round
      if (!room.voteState[catIndex][playerId]) room.voteState[catIndex][playerId] = {};
      room.voteState[catIndex][playerId][voterId] = Boolean(votes[catIndex][playerId]);
    }
  }

  room.votedPlayers.add(voterId);
  touchRoom(room);

  io.to(room.code).emit('game:player-voted', {
    votedCount: room.votedPlayers.size,
    totalPlayers: activePlayerIds(room).length,
  });

  if (allVoted(room)) {
    finishRound(io, room);
  }
}

function finishRound(io: Server, room: Room): void {
  if (room.closed) return;
  if (room.phaseTimeoutId) {
    clearTimeout(room.phaseTimeoutId);
    room.phaseTimeoutId = null;
  }

  const validationResults = validateAnswers(
    room.roundAnswers,
    room.currentLetter,
    room.settings.numCategories,
    room.settings.validationMode,
    room.voteState
  );

  const nicknames: { [playerId: string]: string } = {};
  for (const p of room.players) nicknames[p.id] = p.nickname;

  const roundResults = calculateRoundResults(
    room.roundAnswers,
    validationResults,
    room.settings.numCategories,
    nicknames
  );
  room.roundResults = roundResults;

  // Update total scores
  for (const player of room.players) {
    player.totalScore += sumRoundPoints(roundResults, player.id);
  }

  const isFinalRound = room.currentRound >= room.settings.numRounds;
  const payloadPlayers = room.players.map((p) => ({
    id: p.id,
    nickname: p.nickname,
    totalScore: p.totalScore,
    roundScore: sumRoundPoints(roundResults, p.id),
  }));

  if (isFinalRound) {
    room.phase = 'FINAL_RESULTS';
    io.to(room.code).emit('game:final-results', {
      roundResults: serializeRoundResults(roundResults),
      players: payloadPlayers,
    });
  } else {
    room.phase = 'ROUND_RESULTS';
    io.to(room.code).emit('game:round-results', {
      roundResults: serializeRoundResults(roundResults),
      players: payloadPlayers,
      currentRound: room.currentRound,
      totalRounds: room.settings.numRounds,
    });
  }
  touchRoom(room);
}

function serializeRoundResults(results: { [key: number]: any }): any {
  const serialized: any = {};
  for (const [key, value] of Object.entries(results)) {
    serialized[key] = value;
  }
  return serialized;
}

export function resetForPlayAgain(room: Room): void {
  room.phase = 'LOBBY';
  room.currentRound = 0;
  room.currentLetter = '';
  room.currentCategories = [];
  room.roundAnswers = {};
  room.submittedPlayers = new Set();
  room.voteState = {};
  room.votedPlayers = new Set();
  room.roundResults = {};
  room.usedLetters = [];
  if (room.timerId) {
    clearTimeout(room.timerId);
    room.timerId = null;
  }
  if (room.phaseTimeoutId) {
    clearTimeout(room.phaseTimeoutId);
    room.phaseTimeoutId = null;
  }
  room.timerEndsAt = null;
  for (const player of room.players) {
    player.totalScore = 0;
  }
  touchRoom(room);
}
