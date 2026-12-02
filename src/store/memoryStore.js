// In-memory storage. Used for tests and for quick local runs when DATABASE_URL is not set.
// Everything is lost when the server stops, so use Postgres for real testing.

const clone = (v) => JSON.parse(JSON.stringify(v));

export class MemoryStore {
  constructor() {
    this.users = new Map();
    this.matches = new Map();
  }
  async init() {}

  async createUser(user) {
    this.users.set(user.id, { ...user });
    return { ...user };
  }
  async findUserById(id) {
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }
  async findUserByEmail(email) {
    const e = String(email).toLowerCase();
    for (const u of this.users.values()) if (u.email === e) return { ...u };
    return null;
  }
  async findUserByGoogle(sub) {
    for (const u of this.users.values()) if (u.googleSub === sub) return { ...u };
    return null;
  }
  async updateUser(id, patch) {
    const u = this.users.get(id);
    if (!u) return null;
    Object.assign(u, patch);
    return { ...u };
  }

  async saveMatch(m) {
    this.matches.set(m.id, clone(m));
  }
  async getMatch(id) {
    const m = this.matches.get(id);
    return m ? clone(m) : null;
  }
  async getMatchByCode(code) {
    const c = String(code).toUpperCase();
    for (const m of this.matches.values()) if (m.code === c) return clone(m);
    return null;
  }
  async listMatchesForUser(userId) {
    return [...this.matches.values()]
      .filter((m) => m.umpireId === userId || (m.participants ?? []).includes(userId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(clone);
  }
  async listActive() {
    return [...this.matches.values()].filter((m) => m.stage !== 'complete').map(clone);
  }
}
