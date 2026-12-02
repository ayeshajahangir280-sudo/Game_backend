import http from 'http';
import { config } from './config.js';
import { MemoryStore } from './store/memoryStore.js';
import { PgStore } from './store/pgStore.js';
import { MatchService } from './game/matchService.js';
import { makeAuth } from './http/auth.js';
import { makeApp } from './http/routes.js';
import { makeRealtime } from './realtime/socket.js';

const store = config.databaseUrl ? new PgStore(config.databaseUrl, { ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false }) : new MemoryStore();
await store.init();
if (!config.databaseUrl) console.warn('DATABASE_URL not set: using memory storage (data is lost on restart).');
if (config.jwtSecret === 'dev-secret-change-me') console.warn('JWT_SECRET not set: using an insecure default.');

const auth = makeAuth(store);
const holder = {};
const server = http.createServer((q, r) => holder.app(q, r));
const rt = makeRealtime(server, { auth });
const svc = new MatchService({ store, emit: rt.emit, isOnline: rt.isOnline, log: console.error });
rt.bind(svc);
holder.app = makeApp({ svc, auth });
const n = await svc.loadActive();
server.listen(config.port, () => console.log(`Indoor Cricket API on :${config.port} (${n} live matches resumed)`));
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
