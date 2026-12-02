// PostgreSQL storage. Tables are created automatically on first start.
import pg from 'pg';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  email text UNIQUE NOT NULL,
  name text NOT NULL,
  password_hash text,
  google_sub text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS matches (
  id text PRIMARY KEY,
  code text UNIQUE NOT NULL,
  umpire_id text NOT NULL,
  stage text NOT NULL,
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS matches_umpire_idx ON matches (umpire_id);
CREATE INDEX IF NOT EXISTS matches_stage_idx ON matches (stage);
`;

const toUser = (r) =>
  r && {
    id: r.id,
    email: r.email,
    name: r.name,
    passwordHash: r.password_hash,
    googleSub: r.google_sub,
    createdAt: new Date(r.created_at).getTime(),
  };

export class PgStore {
  constructor(connectionString, { ssl = false } = {}) {
    this.pool = new pg.Pool({
      connectionString,
      ssl: ssl ? { rejectUnauthorized: false } : undefined,
      max: 10,
    });
  }

  async init() {
    await this.pool.query(SCHEMA);
  }

  async createUser(u) {
    await this.pool.query(
      'INSERT INTO users (id, email, name, password_hash, google_sub) VALUES ($1,$2,$3,$4,$5)',
      [u.id, u.email, u.name, u.passwordHash ?? null, u.googleSub ?? null],
    );
    return u;
  }
  async findUserById(id) {
    const r = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return toUser(r.rows[0]) ?? null;
  }
  async findUserByEmail(email) {
    const r = await this.pool.query('SELECT * FROM users WHERE email = $1', [String(email).toLowerCase()]);
    return toUser(r.rows[0]) ?? null;
  }
  async findUserByGoogle(sub) {
    const r = await this.pool.query('SELECT * FROM users WHERE google_sub = $1', [sub]);
    return toUser(r.rows[0]) ?? null;
  }
  async updateUser(id, patch) {
    if (patch.googleSub !== undefined) {
      await this.pool.query('UPDATE users SET google_sub = $2 WHERE id = $1', [id, patch.googleSub]);
    }
    if (patch.name !== undefined) {
      await this.pool.query('UPDATE users SET name = $2 WHERE id = $1', [id, patch.name]);
    }
    return this.findUserById(id);
  }

  async saveMatch(m) {
    await this.pool.query(
      `INSERT INTO matches (id, code, umpire_id, stage, state)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET stage = EXCLUDED.stage, state = EXCLUDED.state, updated_at = now()`,
      [m.id, m.code, m.umpireId, m.stage, JSON.stringify(m)],
    );
  }
  async getMatch(id) {
    const r = await this.pool.query('SELECT state FROM matches WHERE id = $1', [id]);
    return r.rows[0]?.state ?? null;
  }
  async getMatchByCode(code) {
    const r = await this.pool.query('SELECT state FROM matches WHERE code = $1', [String(code).toUpperCase()]);
    return r.rows[0]?.state ?? null;
  }
  async listMatchesForUser(userId) {
    const r = await this.pool.query(
      `SELECT state FROM matches
       WHERE umpire_id = $1 OR state->'participants' @> jsonb_build_array($1::text)
       ORDER BY created_at DESC LIMIT 100`,
      [userId],
    );
    return r.rows.map((x) => x.state);
  }
  async listActive() {
    const r = await this.pool.query(
      `SELECT state FROM matches WHERE stage <> 'complete' AND updated_at > now() - interval '1 day'`,
    );
    return r.rows.map((x) => x.state);
  }
}
