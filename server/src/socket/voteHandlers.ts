import { Server, Socket } from 'socket.io';
import { getRoomBySocketId, getPlayerBySocketId } from '../roomManager';
import { handleVote } from '../gameStateMachine';

export function registerVoteHandlers(io: Server, socket: Socket): void {
  socket.on('game:vote', (data: { votes: { [catIndex: number]: { [playerId: string]: boolean } } }, callback) => {
    const room = getRoomBySocketId(socket.id);
    if (!room) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }
    if (room.phase !== 'VALIDATION') {
      callback?.({ ok: false, error: 'Not in validation phase' });
      return;
    }
    // Vote must be attributed to the stable player id, not the current socket
    // id, or a reconnected player is treated as a separate voter (and can vote
    // on their own answers).
    const player = getPlayerBySocketId(room, socket.id);
    if (!player) {
      callback?.({ ok: false, error: 'Not in a room' });
      return;
    }

    handleVote(io, room, player.id, data?.votes ?? {});
    callback?.({ ok: true });
  });
}
