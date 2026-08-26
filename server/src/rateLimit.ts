import { Socket } from 'socket.io';

/**
 * Per-socket sliding-window limiter.
 *
 * Over-limit packets are DROPPED, never answered with an error and never cause a
 * disconnect. Disconnecting an over-eager client would reintroduce exactly the
 * class of bug this codebase just fixed: players being ejected mid-game for
 * reasons they cannot see. A dropped packet is recoverable; a kick is not.
 */

const WINDOW_MS = 10_000;
// Generous enough that normal play never comes close, low enough to blunt a
// flood. Slider drags are debounced client-side.
const MAX_PER_WINDOW = 60;
// Room creation is the expensive one - it allocates a room that lives until it
// goes stale - so it gets its own tighter budget.
const MAX_CREATES_PER_WINDOW = 5;

interface Bucket {
  windowStart: number;
  total: number;
  creates: number;
  warned: boolean;
}

const buckets = new Map<string, Bucket>();

function bucketFor(socketId: string, now: number): Bucket {
  let b = buckets.get(socketId);
  if (!b || now - b.windowStart > WINDOW_MS) {
    b = { windowStart: now, total: 0, creates: 0, warned: false };
    buckets.set(socketId, b);
  }
  return b;
}

function isAllowed(socketId: string, event: string): boolean {
  const now = Date.now();
  const b = bucketFor(socketId, now);

  b.total++;
  if (event === 'room:create') b.creates++;

  if (b.total > MAX_PER_WINDOW) return false;
  if (event === 'room:create' && b.creates > MAX_CREATES_PER_WINDOW) return false;
  return true;
}

export function attachRateLimit(socket: Socket): void {
  socket.use(([event], next) => {
    if (isAllowed(socket.id, String(event))) {
      next();
      return;
    }
    const b = buckets.get(socket.id);
    if (b && !b.warned) {
      b.warned = true;
      console.warn(`Rate limit: dropping "${event}" from ${socket.id}`);
    }
    // Deliberately not calling next() - the packet is ignored and the socket
    // stays connected.
  });

  socket.on('disconnect', () => {
    buckets.delete(socket.id);
  });
}
