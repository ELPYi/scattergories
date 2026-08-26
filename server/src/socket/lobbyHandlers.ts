import { Server, Socket } from 'socket.io';
import {
  createRoom,
  joinRoom,
  getRoom,
  removePlayer,
  getRoomBySocketId,
  getPlayerBySocketId,
  updateSettings,
  markPlayerDisconnected,
  reconnectPlayer,
  touchRoom,
} from '../roomManager';
import { checkPhaseCompletion } from '../gameStateMachine';
import { Player, Room } from '../types';

function serializePlayers(room: Room) {
  return room.players.map((p) => ({
    id: p.id,
    nickname: p.nickname,
    isHost: p.isHost,
    connected: p.connected,
    totalScore: p.totalScore,
  }));
}

function buildAnswersForVoting(room: Room) {
  const answersForVoting: { [playerId: string]: { nickname: string; answers: { [catIndex: number]: string } } } = {};
  for (const player of room.players) {
    if (room.roundAnswers[player.id]) {
      answersForVoting[player.id] = {
        nickname: player.nickname,
        answers: room.roundAnswers[player.id],
      };
    }
  }
  return answersForVoting;
}

function serializeRoundResults(results: { [key: number]: any }) {
  const out: any = {};
  for (const [k, v] of Object.entries(results)) out[k] = v;
  return out;
}

function serializeRoom(room: Room, viewer?: Player) {
  return {
    code: room.code,
    // So a reconnecting client restores its "already submitted / already voted"
    // state instead of offering a blank form it will not be allowed to send.
    hasSubmitted: viewer ? room.submittedPlayers.has(viewer.id) : false,
    hasVoted: viewer ? room.votedPlayers.has(viewer.id) : false,
    players: serializePlayers(room),
    settings: room.settings,
    phase: room.phase,
    currentRound: room.currentRound,
    totalRounds: room.settings.numRounds,
    currentLetter: room.currentLetter,
    categories: room.currentCategories,
    timerEndsAt: room.timerEndsAt,
    // Phase-specific data for reconnecting players
    answersForVoting: room.phase === 'VALIDATION' ? buildAnswersForVoting(room) : null,
    roundResults: (room.phase === 'ROUND_RESULTS' || room.phase === 'FINAL_RESULTS')
      ? serializeRoundResults(room.roundResults)
      : null,
    playerScores: (room.phase === 'ROUND_RESULTS' || room.phase === 'FINAL_RESULTS')
      ? room.players.map((p) => ({ id: p.id, nickname: p.nickname, totalScore: p.totalScore }))
      : null,
  };
}

export function registerLobbyHandlers(io: Server, socket: Socket): void {
  socket.on('room:create', (data: { nickname: string }, callback) => {
    const room = createRoom(socket.id, data.nickname);
    socket.join(room.code);
    const player = room.players[0];
    callback({ ok: true, room: serializeRoom(room, player), playerId: player.id, token: player.token });
  });

  socket.on('room:join', (data: { code: string; nickname: string }, callback) => {
    const room = joinRoom(data.code, socket.id, data.nickname);
    if (!room) {
      callback({ ok: false, error: 'Room not found, full, or nickname taken' });
      return;
    }
    socket.join(room.code);
    const player = getPlayerBySocketId(room, socket.id)!;
    callback({ ok: true, room: serializeRoom(room, player), playerId: player.id, token: player.token });

    // Notify others
    socket.to(room.code).emit('room:player-joined', {
      player: {
        id: player.id,
        nickname: player.nickname,
        isHost: false,
        connected: true,
        totalScore: 0,
      },
    });
  });

  socket.on('room:rejoin', (data: { code: string; token: string }, callback) => {
    const room = getRoom(data.code ?? '');
    if (!room) {
      callback({ ok: false, error: 'Room not found', fatal: true });
      return;
    }

    const result = reconnectPlayer(room, data.token, socket.id);
    if (!result) {
      // Token no longer matches a slot — they were removed after the grace
      // period, or the session belongs to a room that has since been recycled.
      callback({ ok: false, error: 'Your seat in this room is no longer held', fatal: true });
      return;
    }

    const { player, staleSocketId } = result;

    // Close the half-open socket this player was previously on, so it cannot
    // later fire a `disconnect` that clobbers the fresh connection.
    if (staleSocketId) {
      const stale = io.sockets.sockets.get(staleSocketId);
      if (stale) {
        stale.removeAllListeners('disconnect');
        stale.leave(room.code);
        stale.disconnect(true);
      }
    }

    socket.join(room.code);

    // Notify others that this player is back
    socket.to(room.code).emit('room:player-rejoined', {
      players: serializePlayers(room),
    });

    callback({ ok: true, room: serializeRoom(room, player), playerId: player.id, token: player.token });
  });

  socket.on('room:update-settings', (data: { settings: any }, callback) => {
    const room = getRoomBySocketId(socket.id);
    if (!room) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }
    const player = getPlayerBySocketId(room, socket.id);
    if (!player?.isHost) {
      callback?.({ ok: false, error: 'Not the host' });
      return;
    }
    // Changing numCategories mid-round would desync validation and scoring from
    // the categories players actually answered.
    if (room.phase !== 'LOBBY') {
      callback?.({ ok: false, error: 'Settings can only be changed in the lobby' });
      return;
    }
    updateSettings(room, data.settings);
    io.to(room.code).emit('room:settings-updated', { settings: room.settings });
    callback?.({ ok: true });
  });

  // Intentional leave — remove immediately
  socket.on('room:leave', () => {
    handlePermanentLeave(io, socket);
  });

  // Unexpected disconnect (tab switch, network drop) — grace period
  socket.on('disconnect', () => {
    handleTemporaryDisconnect(io, socket);
  });
}

function handleTemporaryDisconnect(io: Server, socket: Socket): void {
  const room = getRoomBySocketId(socket.id);
  if (!room) return;

  const player = getPlayerBySocketId(room, socket.id);
  if (!player) return;

  const playerId = player.id;
  const roomCode = room.code;

  markPlayerDisconnected(room, socket.id, (removedPlayerId) => {
    // Grace period expired — player permanently removed
    if (room.closed || room.players.length === 0) return;
    io.to(roomCode).emit('room:player-left', {
      playerId: removedPlayerId,
      players: serializePlayers(room),
    });
    // Losing a player can be what completes the current phase.
    checkPhaseCompletion(io, room);
  });

  socket.leave(roomCode);

  // Immediately notify others that the player is disconnected (but may return)
  io.to(roomCode).emit('room:player-disconnected', {
    playerId,
    players: serializePlayers(room),
  });

  // The remaining players may now be the only ones we were waiting on.
  checkPhaseCompletion(io, room);
}

function handlePermanentLeave(io: Server, socket: Socket): void {
  const room = getRoomBySocketId(socket.id);
  if (!room) return;

  const player = getPlayerBySocketId(room, socket.id);
  const playerId = player?.id;
  const roomCode = room.code;

  removePlayer(room, socket.id);
  socket.leave(roomCode);
  touchRoom(room);

  if (!room.closed && room.players.length > 0) {
    io.to(roomCode).emit('room:player-left', {
      playerId,
      players: serializePlayers(room),
    });
    checkPhaseCompletion(io, room);
  }
}
