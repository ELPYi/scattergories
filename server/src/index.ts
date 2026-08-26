import express from 'express';
import { createServer } from 'http';
import path from 'path';
import cors from 'cors';
import { setupSocketIO } from './socket';
import { cleanupStaleRooms } from './roomManager';

const app = express();
app.use(cors());
app.use(express.json());

const httpServer = createServer(app);

const io = setupSocketIO(httpServer);

// Health check
app.get('/health', (_, res) => {
  res.json({ status: 'ok' });
});

// Serve built client in production
const clientDist = path.join(__dirname, '../../client/dist');
app.use(express.static(clientDist));
app.get('*', (_req, res) => {
  res.sendFile(path.join(clientDist, 'index.html'));
});

// Reap rooms that have been empty and quiet for a while
setInterval(cleanupStaleRooms, 5 * 60 * 1000);

const PORT = process.env.PORT || 3001;
const server = httpServer.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`Scattergories server running on port ${PORT} (all interfaces)`);
});

// Close sockets deliberately on redeploy so clients see a clean disconnect and
// start reconnecting straight away, rather than waiting out a ping timeout.
// Room state is in memory, so games do not survive a restart either way.
let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down`);
    io.close(() => server.close(() => process.exit(0)));
    // Don't hang forever if a socket refuses to close.
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
