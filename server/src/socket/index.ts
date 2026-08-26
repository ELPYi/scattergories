import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { registerLobbyHandlers } from './lobbyHandlers';
import { registerGameHandlers } from './gameHandlers';
import { registerVoteHandlers } from './voteHandlers';
import { attachRateLimit } from '../rateLimit';

export function setupSocketIO(httpServer: HttpServer): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
    // Defaults (25s/20s) leave the server holding a half-open socket for up to
    // 45s after a client has already given up and reconnected. Tightening this
    // shrinks the window in which the server's view of who is connected is
    // stale.
    pingInterval: 10_000,
    pingTimeout: 10_000,
  });

  io.on('connection', (socket) => {
    console.log(`Player connected: ${socket.id}`);

    attachRateLimit(socket);
    registerLobbyHandlers(io, socket);
    registerGameHandlers(io, socket);
    registerVoteHandlers(io, socket);
  });

  return io;
}
