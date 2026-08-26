import { Server, Socket } from 'socket.io';
import { getRoomBySocketId, getPlayerBySocketId } from '../roomManager';
import { startRound, handlePlayerSubmit, resetForPlayAgain } from '../gameStateMachine';
import { Player, Room } from '../types';

const MAX_ANSWER_LEN = 60;

/**
 * Resolves the acting player from the live socket. `socket.id` changes on every
 * reconnect while `player.id` is stable, so anything keyed by player identity
 * (answers, votes, scores) must use the latter — otherwise a reconnected
 * player's answers are filed under an id nothing else looks up, and they score
 * zero for the round.
 */
function resolveActor(socket: Socket): { room: Room; player: Player } | null {
  const room = getRoomBySocketId(socket.id);
  if (!room) return null;
  const player = getPlayerBySocketId(room, socket.id);
  if (!player) return null;
  return { room, player };
}

/** Keeps a hostile or buggy client from stuffing the room with junk. */
function sanitizeAnswers(
  raw: unknown,
  numCategories: number
): { [catIndex: number]: string } {
  const out: { [catIndex: number]: string } = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= numCategories) continue;
    if (typeof value !== 'string') continue;
    out[idx] = value.trim().slice(0, MAX_ANSWER_LEN);
  }
  return out;
}

export function registerGameHandlers(io: Server, socket: Socket): void {
  socket.on('game:start', (_, callback) => {
    const actor = resolveActor(socket);
    if (!actor) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }
    const { room, player } = actor;
    if (!player.isHost) {
      callback?.({ ok: false, error: 'Not the host' });
      return;
    }
    if (room.players.filter((p) => p.connected).length < 2) {
      callback?.({ ok: false, error: 'Need at least 2 players' });
      return;
    }
    if (room.phase !== 'LOBBY') {
      callback?.({ ok: false, error: 'Game already in progress' });
      return;
    }

    callback?.({ ok: true });
    startRound(io, room);
  });

  socket.on('game:submit-answers', (data: { answers: unknown }, callback) => {
    const actor = resolveActor(socket);
    if (!actor) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }
    const { room, player } = actor;
    handlePlayerSubmit(
      io,
      room,
      player.id,
      sanitizeAnswers(data?.answers, room.settings.numCategories)
    );
    callback?.({ ok: true });
  });

  socket.on('game:next-round', (_, callback) => {
    const actor = resolveActor(socket);
    if (!actor) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }
    const { room, player } = actor;
    if (!player.isHost) {
      callback?.({ ok: false, error: 'Not the host' });
      return;
    }
    if (room.phase !== 'ROUND_RESULTS') {
      callback?.({ ok: false, error: 'Not in round results phase' });
      return;
    }

    callback?.({ ok: true });
    startRound(io, room);
  });

  socket.on('game:play-again', (_, callback) => {
    const actor = resolveActor(socket);
    if (!actor) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }
    const { room, player } = actor;
    if (!player.isHost) {
      callback?.({ ok: false, error: 'Not the host' });
      return;
    }
    if (room.phase !== 'FINAL_RESULTS') {
      callback?.({ ok: false, error: 'Not in final results phase' });
      return;
    }

    resetForPlayAgain(room);
    callback?.({ ok: true });

    io.to(room.code).emit('game:play-again', {
      players: room.players.map((p) => ({
        id: p.id,
        nickname: p.nickname,
        isHost: p.isHost,
        connected: p.connected,
        totalScore: 0,
      })),
    });
  });
}
