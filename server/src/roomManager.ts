import { randomUUID } from 'crypto';
import { Room, Player, RoomSettings, DEFAULT_SETTINGS } from './types';
import { generateRoomCode, sanitizeNickname } from './utils';

const rooms = new Map<string, Room>();

// Grace-period timers, keyed by the STABLE player id (not socketId, which
// changes on every reconnect).
const disconnectTimers = new Map<string, NodeJS.Timeout>();
const RECONNECT_GRACE_MS = 30_000; // 30 seconds
// A room with nobody connected is only reaped once it has been quiet this long,
// so a whole-room blip does not destroy an in-progress game.
const STALE_ROOM_MS = 30 * 60_000; // 30 minutes

function makePlayer(socketId: string, nickname: string, isHost: boolean): Player {
  return {
    id: socketId,
    socketId,
    token: randomUUID(),
    nickname: sanitizeNickname(nickname),
    isHost,
    connected: true,
    totalScore: 0,
  };
}

export function touchRoom(room: Room): void {
  room.lastActivityAt = Date.now();
}

export function createRoom(socketId: string, nickname: string): Room {
  let code: string;
  do {
    code = generateRoomCode();
  } while (rooms.has(code));

  const room: Room = {
    code,
    players: [makePlayer(socketId, nickname, true)],
    settings: { ...DEFAULT_SETTINGS },
    phase: 'LOBBY',
    currentRound: 0,
    currentLetter: '',
    currentCategories: [],
    roundAnswers: {},
    submittedPlayers: new Set(),
    voteState: {},
    votedPlayers: new Set(),
    roundResults: {},
    timerEndsAt: null,
    timerId: null,
    phaseTimeoutId: null,
    usedLetters: [],
    lastActivityAt: Date.now(),
    closed: false,
  };

  rooms.set(code, room);
  return room;
}

export function joinRoom(code: string, socketId: string, nickname: string): Room | null {
  const room = rooms.get(code.toUpperCase());
  if (!room) return null;
  if (room.phase !== 'LOBBY') return null;

  // Nickname must be unique among everyone still holding a slot — including
  // players who are mid-reconnect — or their rejoin would resolve ambiguously.
  const clean = sanitizeNickname(nickname);
  if (!clean) return null;
  const nameTaken = room.players.some((p) => p.nickname.toLowerCase() === clean.toLowerCase());
  if (nameTaken) return null;

  room.players.push(makePlayer(socketId, clean, false));
  touchRoom(room);
  return room;
}

export function getRoom(code: string): Room | undefined {
  return rooms.get(code.toUpperCase());
}

export function getRoomBySocketId(socketId: string): Room | undefined {
  for (const room of rooms.values()) {
    if (room.players.some((p) => p.socketId === socketId)) {
      return room;
    }
  }
  return undefined;
}

export function getPlayerBySocketId(room: Room, socketId: string): Player | undefined {
  return room.players.find((p) => p.socketId === socketId);
}

function clearRoomTimers(room: Room): void {
  if (room.timerId) clearTimeout(room.timerId);
  if (room.phaseTimeoutId) clearTimeout(room.phaseTimeoutId);
  room.timerId = null;
  room.phaseTimeoutId = null;
}

function destroyRoom(room: Room): void {
  room.closed = true;
  clearRoomTimers(room);
  // Drop any grace timers still pending for this room's players, otherwise they
  // fire minutes later against an orphaned room object.
  for (const player of room.players) {
    const timer = disconnectTimers.get(player.id);
    if (timer) {
      clearTimeout(timer);
      disconnectTimers.delete(player.id);
    }
  }
  rooms.delete(room.code);
}

export function removePlayerById(room: Room, playerId: string): boolean {
  const idx = room.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return false;

  const timer = disconnectTimers.get(playerId);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(playerId);
  }

  const wasHost = room.players[idx].isHost;
  room.players.splice(idx, 1);

  // Their round state goes with them so completion checks stay accurate.
  delete room.roundAnswers[playerId];
  room.submittedPlayers.delete(playerId);
  room.votedPlayers.delete(playerId);

  if (room.players.length === 0) {
    destroyRoom(room);
    return true;
  }

  // Promote a new host if the host left. Prefer someone connected, but fall
  // back to any remaining player so the room is never left host-less.
  if (wasHost) {
    const nextHost = room.players.find((p) => p.connected) ?? room.players[0];
    nextHost.isHost = true;
  }

  touchRoom(room);
  return true;
}

export function removePlayer(room: Room, socketId: string): boolean {
  const player = getPlayerBySocketId(room, socketId);
  if (!player) return false;
  return removePlayerById(room, player.id);
}

/**
 * Marks a player as disconnected and starts a grace-period timer.
 * `onExpired` is called if the player does not reconnect in time, after they
 * have been permanently removed. Returns false if the player was not found.
 */
export function markPlayerDisconnected(
  room: Room,
  socketId: string,
  onExpired: (removedPlayerId: string) => void
): boolean {
  const player = getPlayerBySocketId(room, socketId);
  if (!player) return false;

  player.connected = false;
  touchRoom(room);

  // Hand over the crown immediately. Waiting for the grace period to expire left
  // the room with no host for 30s, and only the host can advance a round - so a
  // host dropping on the results screen stalled everyone.
  if (player.isHost) {
    const nextHost = room.players.find((p) => p.connected);
    if (nextHost) {
      player.isHost = false;
      nextHost.isHost = true;
    }
  }

  const playerId = player.id;

  // Replace any timer already pending for this player.
  const existing = disconnectTimers.get(playerId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    disconnectTimers.delete(playerId);
    if (room.closed) return;
    removePlayerById(room, playerId);
    onExpired(playerId);
  }, RECONNECT_GRACE_MS);

  disconnectTimers.set(playerId, timer);
  return true;
}

/**
 * Reclaims a player's slot using their reconnect token and points it at the new
 * socket.
 *
 * Deliberately does NOT require the player to be marked disconnected. When a
 * connection dies without a clean close (mobile handoff, sleep/wake, a
 * backgrounded tab) the browser reconnects within ~1s while the server sits on a
 * half-open socket for up to `pingInterval + pingTimeout`. Requiring
 * `!connected` here meant every such reconnect was rejected and the client
 * bounced itself back to the landing page mid-game.
 *
 * Returns the player plus the now-orphaned socket id, so the caller can close
 * the stale connection.
 */
export function reconnectPlayer(
  room: Room,
  token: string,
  newSocketId: string
): { player: Player; staleSocketId: string | null } | null {
  if (!token) return null;
  const player = room.players.find((p) => p.token === token);
  if (!player) return null;

  const timer = disconnectTimers.get(player.id);
  if (timer) {
    clearTimeout(timer);
    disconnectTimers.delete(player.id);
  }

  const staleSocketId = player.socketId !== newSocketId ? player.socketId : null;
  player.socketId = newSocketId;
  player.connected = true;
  touchRoom(room);

  return { player, staleSocketId };
}

export function updateSettings(room: Room, settings: Partial<RoomSettings>): void {
  if (settings.timerSeconds !== undefined) {
    room.settings.timerSeconds = Math.max(30, Math.min(300, settings.timerSeconds));
  }
  if (settings.numRounds !== undefined) {
    room.settings.numRounds = Math.max(1, Math.min(10, settings.numRounds));
  }
  if (settings.numCategories !== undefined) {
    room.settings.numCategories = Math.max(3, Math.min(16, settings.numCategories));
  }
  if (settings.validationMode !== undefined) {
    room.settings.validationMode = settings.validationMode;
  }
  touchRoom(room);
}

export function deleteRoom(code: string): void {
  const room = rooms.get(code);
  if (room) destroyRoom(room);
}

/** Reap rooms that have had nobody connected and no activity for a while. */
export function cleanupStaleRooms(): void {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    const anyConnected = room.players.some((p) => p.connected);
    if (!anyConnected && now - room.lastActivityAt > STALE_ROOM_MS) {
      destroyRoom(room);
    }
  }
}
