import { Server } from 'socket.io';
import { config } from '../config.js';

// Rooms: "m:<matchId>". Clients may watch without signing in (public by code) but only signed-in
// users count as "online" for bot takeover.
export function makeRealtime(httpServer, { auth }) {
  const io = new Server(httpServer, { cors: { origin: config.corsOrigin }, pingInterval: 5000, pingTimeout: 8000 });
  const online = new Map(); // matchId -> Map(userId -> socket count)
  let svc = null;

  const isOnline = (matchId, userId) => (online.get(matchId)?.get(userId) ?? 0) > 0;
  const emit = (matchId, name, payload) => io.to(`m:${matchId}`).emit(name, payload);

  io.on('connection', (socket) => {
    socket.data.rooms = new Set();
    socket.on('time', (_a, ack) => typeof ack === 'function' && ack(Date.now()));
    socket.on('auth', async (token, ack) => {
      const u = await auth.verify(token);
      socket.data.user = u;
      typeof ack === 'function' && ack(!!u);
    });
    socket.on('watch', async ({ matchId, code }, ack) => {
      try {
        const m = matchId ? await svc.load(matchId) : await svc.loadByCode(code);
        socket.join(`m:${m.id}`);
        socket.data.rooms.add(m.id);
        const u = socket.data.user;
        if (u) {
          const map = online.get(m.id) ?? new Map();
          map.set(u.id, (map.get(u.id) ?? 0) + 1);
          online.set(m.id, map);
        }
        socket.emit('state', svc.snapshot(m));
        typeof ack === 'function' && ack({ ok: true, id: m.id });
      } catch (e) {
        typeof ack === 'function' && ack({ ok: false, error: e.message });
      }
    });
    socket.on('unwatch', ({ matchId }) => leave(socket, matchId));
    socket.on('disconnect', () => [...socket.data.rooms].forEach((id) => leave(socket, id, true)));
  });

  function leave(socket, matchId, gone = false) {
    if (!socket.data.rooms.has(matchId)) return;
    socket.data.rooms.delete(matchId);
    if (!gone) socket.leave(`m:${matchId}`);
    const u = socket.data.user;
    const map = online.get(matchId);
    if (u && map) {
      const n = (map.get(u.id) ?? 1) - 1;
      n <= 0 ? map.delete(u.id) : map.set(u.id, n);
    }
    svc?.onPresence(matchId);
  }

  return { io, emit, isOnline, bind: (s) => { svc = s; } };
}
