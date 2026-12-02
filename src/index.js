import http from 'http';
import { config } from './config.js';
import { MemoryStore } from './store/memoryStore.js';
import { PgStore } from './store/pgStore.js';
import { MatchService } from './game/matchService.js';
import { makeAuth } from './http/auth.js';
import { makeApp } from './http/routes.js';
import { makeRealtime } from './realtime/socket.js';

function checkDatabaseUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL. Expected postgres://USER:PASSWORD@HOST:5432/DBNAME');
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error(`DATABASE_URL must start with postgres:// (got ${u.protocol}//)`);
  if (!u.hostname || ['host', 'hostname', 'your-host', 'your_db_host'].includes(u.hostname.toLowerCase())) {
    throw new Error(
      `DATABASE_URL still uses the placeholder host "${u.hostname}" from .env.example. ` +
        'Set it to your real Postgres server, e.g. postgres://indoor:indoor@db:5432/indoor (docker-compose) or the URL from your DB provider.',
    );
  }
}

async function initWithRetry(s, attempts = 10, delayMs = 3000) {
  for (let i = 1; ; i++) {
    try {
      return await s.init();
    } catch (e) {
      if (i >= attempts) throw e;
      console.warn(`Database not reachable (${e.code ?? e.message}), retry ${i}/${attempts - 1} in ${delayMs / 1000}s...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

let store;
try {
  if (config.databaseUrl) checkDatabaseUrl(config.databaseUrl);
  store = config.databaseUrl ? new PgStore(config.databaseUrl, { ssl: process.env.PGSSL === 'true' }) : new MemoryStore();
  await initWithRetry(store, config.databaseUrl ? 10 : 1);
} catch (e) {
  console.error(`Startup failed: ${e.message}`);
  process.exit(1);
}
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
