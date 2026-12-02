// The heart of the app: creates matches, runs the lobby, and drives every ball.
//
// Rules of thumb used throughout:
//  * Every change to a match happens synchronously on the in-memory copy, then commit() saves it
//    and tells every connected screen. That keeps timers, umpire actions and player inputs from
//    ever interleaving half way through an update.
//  * The server decides every result. Phones only send "I chose this" and the time they chose it.
//  * Timers carry a token. Whenever the match moves on, the token changes and old timers do nothing.

import { randomUUID } from 'crypto';
import * as E from '../engine/match.engine.js';
import * as P from './play.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '../errors.js';
import { RealScheduler } from './scheduler.js';

const uid = () => randomUUID();
const clone = (v) => JSON.parse(JSON.stringify(v));
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const BOT_NAMES = ['Aman', 'Bilal', 'Danish', 'Faraz', 'Hamza', 'Imran', 'Junaid', 'Kamran', 'Luqman', 'Moiz', 'Naveed', 'Omar'];

export const MAX_TEAM_SIZE = 12;

export const DEFAULT_DELAYS = {
  botThink: 900, // pause before a bot bowls, so it feels natural
  bowlTimeout: 15000, // how long a human bowler has to choose
  resultMs: 2400, // how long the result of a ball stays on screen
  overBreakMs: 5000,
  skinBreakMs: 7000,
  inningsBreakMs: 12000,
  tossMs: 3500,
  graceMs: 350, // extra time after the last timing window before a missed swing is declared
};

const MANUAL_CODES = new Set([
  ...E.RUN_CODES,
  ...E.EXTRA_CODES.map((c) => c.code),
  ...E.DISMISSAL_CODES.map((c) => c.code),
]);

function normalizeSettings(input = {}, prev = {}) {
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return d;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };
  const text = (v, d, max) => {
    const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '';
    return s || d;
  };
  return {
    name: text(input.name, prev.name ?? 'Indoor Cricket Match', 40),
    teamAName: text(input.teamAName, prev.teamAName ?? 'Team A', 24),
    teamBName: text(input.teamBName, prev.teamBName ?? 'Team B', 24),
    skins: num(input.skins ?? prev.skins, 4, 1, 6),
    oversPerSkin: num(input.oversPerSkin ?? prev.oversPerSkin, 4, 1, 10),
    oversPerPlayer: num(input.oversPerPlayer ?? prev.oversPerPlayer, 2, 1, 6),
    autoplay: typeof input.autoplay === 'boolean' ? input.autoplay : (prev.autoplay ?? true),
  };
}

export function requiredPlayers(m) {
  return Math.max(2 * m.skins, Math.ceil((m.skins * m.oversPerSkin) / m.oversPerPlayer), 2);
}

function shortName(name) {
  return E.normalizeShortName(name);
}

function makeTeam(name) {
  return { id: uid(), name, short: shortName(name), players: [] };
}

function playerById(m, id) {
  for (const team of m.teams) {
    const p = team.players.find((x) => x.id === id);
    if (p) return p;
  }
  return null;
}

export class MatchService {
  constructor({ store, scheduler = new RealScheduler(), rng = Math.random, delays = {}, emit = () => {}, isOnline = () => true, log = () => {} }) {
    this.store = store;
    this.sched = scheduler;
    this.rng = rng;
    this.delays = { ...DEFAULT_DELAYS, ...delays };
    this.emit = emit;
    this.isOnline = isOnline;
    this.log = log;
    this.cache = new Map();
    this.loading = new Map();
    this.codes = new Map();
    this.rt = new Map();
  }

  now() {
    return this.sched.now();
  }

  // ---------- loading and saving ----------

  runtime(id) {
    let r = this.rt.get(id);
    if (!r) {
      r = { token: 0, cancels: [], pending: null, botArmed: false, save: Promise.resolve() };
      this.rt.set(id, r);
    }
    return r;
  }

  async load(id) {
    const cached = this.cache.get(id);
    if (cached) return cached;
    if (this.loading.has(id)) return this.loading.get(id);
    const p = (async () => {
      const data = await this.store.getMatch(id);
      if (!data) throw new NotFoundException('Match not found.');
      this.cache.set(id, data);
      this.codes.set(data.code, id);
      this.resume(id);
      return this.cache.get(id);
    })();
    this.loading.set(id, p);
    try {
      return await p;
    } finally {
      this.loading.delete(id);
    }
  }

  async loadByCode(code) {
    const c = String(code ?? '').trim().toUpperCase();
    if (!c) throw new BadRequestException('Enter a match code.');
    const known = this.codes.get(c);
    if (known) return this.load(known);
    const data = await this.store.getMatchByCode(c);
    if (!data) throw new NotFoundException('No match found with that code.');
    return this.load(data.id);
  }

  /** Called once at start-up: wake up matches that were running when the server stopped. */
  async loadActive() {
    const list = await this.store.listActive();
    for (const data of list) {
      if (!this.cache.has(data.id)) {
        this.cache.set(data.id, data);
        this.codes.set(data.code, data.id);
        this.resume(data.id);
      }
    }
    return list.length;
  }

  commit(m) {
    m.revision = (m.revision ?? 0) + 1;
    m.updatedAt = this.now();
    this.cache.set(m.id, m);
    const rt = this.runtime(m.id);
    const snapshot = clone(m);
    rt.save = rt.save
      .then(() => this.store.saveMatch(snapshot))
      .catch((e) => this.log('Could not save match', m.id, e?.message ?? e));
    this.emit(m.id, 'state', this.snapshot(m));
    return m;
  }

  // ---------- timers ----------

  after(id, ms, fn) {
    const rt = this.runtime(id);
    const token = rt.token;
    const cancel = this.sched.after(ms, () => {
      if (rt.token !== token) return;
      try {
        fn();
      } catch (e) {
        this.log('Game timer error', id, e?.stack ?? e);
        this.recover(id);
      }
    });
    rt.cancels.push(cancel);
  }

  clearTimers(id) {
    const rt = this.runtime(id);
    rt.token += 1;
    for (const c of rt.cancels) c();
    rt.cancels = [];
    rt.pending = null;
    rt.botArmed = false;
  }

  /** If anything unexpected goes wrong inside a timer, pause the match instead of freezing it. */
  recover(id) {
    const m = this.cache.get(id);
    if (!m || m.stage === 'complete') return;
    try {
      this.clearTimers(id);
      m.game.ball = null;
      m.game.paused = true;
      m.game.phase = 'paused';
      m.lastEvent = { label: 'Paused - the umpire can resume', ts: this.now() };
      this.commit(m);
    } catch (e) {
      this.log('Recover failed', id, e?.message ?? e);
    }
  }

  /** After a server restart, put a live match back on its feet. */
  resume(id) {
    const m = this.cache.get(id);
    if (!m || m.stage === 'setup' || m.stage === 'complete') return;
    if (m.game.paused) return;
    m.game.ball = null;
    this.after(id, 500, () => this.progress(id));
  }

  // ---------- accounts and lists ----------

  async uniqueCode() {
    for (let i = 0; i < 30; i += 1) {
      let code = '';
      for (let k = 0; k < 6; k += 1) code += CODE_CHARS[Math.floor(this.rng() * CODE_CHARS.length)];
      if (!this.codes.has(code) && !(await this.store.getMatchByCode(code))) return code;
    }
    throw new ConflictException('Could not make a match code. Please try again.');
  }

  async create(user, input) {
    const s = normalizeSettings(input);
    const id = uid();
    const code = await this.uniqueCode();
    const base = E.createMatchState({
      id,
      sport: 'Indoor Cricket',
      teams: [makeTeam(s.teamAName), makeTeam(s.teamBName)],
      skins: s.skins,
      oversPerSkin: s.oversPerSkin,
      oversPerPlayer: s.oversPerPlayer,
      timerMinutes: 0,
      tossWinner: 0,
      tossDecision: 'bat',
      rules: { matchOversRequired: s.skins * s.oversPerSkin * 2 },
    });
    const m = {
      ...base,
      stage: 'setup',
      innings: [],
      current: 0,
      name: s.name,
      code,
      umpireId: user.id,
      umpireName: user.name,
      participants: [],
      revision: 0,
      createdAt: this.now(),
      lastEvent: { label: 'Match created', ts: this.now() },
      game: { phase: 'lobby', autoplay: s.autoplay, paused: false, ball: null, lastResult: null, missed: {}, breakUntil: null },
    };
    this.commit(m);
    this.codes.set(code, id);
    return m;
  }

  /** One person plays alone against bots. The creator stays the umpire but also plays. */
  async createPractice(user, { skill = 'normal', skins = 1, oversPerSkin = 2 } = {}) {
    const m = await this.create(user, {
      name: 'Practice vs Computer',
      teamAName: 'You',
      teamBName: 'Computer',
      skins,
      oversPerSkin,
      oversPerPlayer: 1,
      autoplay: true,
    });
    m.teams[0].players.push({ id: uid(), name: user.name, userId: user.id });
    if (!m.participants.includes(user.id)) m.participants.push(user.id);
    this.commit(m);
    await this.fillBots(m.id, user, skill);
    await this.start(m.id, user);
    return this.cache.get(m.id);
  }

  async listFor(user) {
    const list = await this.store.listMatchesForUser(user.id);
    return list.map((m) => {
      // Prefer the live in-memory copy when we have it.
      const live = this.cache.get(m.id) ?? m;
      return this.summary(live, user.id);
    });
  }

  summary(m, userId) {
    return {
      id: m.id,
      code: m.code,
      name: m.name,
      stage: m.stage,
      role: m.umpireId === userId ? 'umpire' : 'player',
      teams: m.teams.map((t) => t.name),
      scores: this.teamScores(m),
      result: m.stage === 'complete' ? m.result ?? E.resultText(m) : null,
      createdAt: m.createdAt,
    };
  }

  teamScores(m) {
    const scores = [0, 0];
    for (const inn of m.innings) scores[inn.battingTeam] += E.inningsTotal(inn);
    return scores;
  }

  // ---------- reading ----------

  async get(id) {
    return this.snapshot(await this.load(id));
  }

  async getByCode(code) {
    return this.snapshot(await this.loadByCode(code));
  }

  snapshot(m) {
    const out = {
      id: m.id,
      code: m.code,
      sport: m.sport,
      name: m.name,
      umpireId: m.umpireId,
      umpireName: m.umpireName,
      revision: m.revision,
      stage: m.stage,
      teams: m.teams,
      skins: m.skins,
      oversPerSkin: m.oversPerSkin,
      oversPerPlayer: m.oversPerPlayer,
      rules: m.rules,
      tossWinner: m.tossWinner,
      tossDecision: m.tossDecision,
      current: m.current,
      lastEvent: m.lastEvent,
      result: m.result ?? null,
      createdAt: m.createdAt,
      serverNow: this.now(),
      game: { ...m.game, missed: undefined },
      required: requiredPlayers(m),
      innings: m.innings.map((inn) => ({
        battingTeam: inn.battingTeam,
        skin: inn.skin,
        over: inn.over,
        strikerId: inn.strikerId,
        nonStrikerId: inn.nonStrikerId,
        bowlerId: inn.bowlerId,
        completedBatters: inn.completedBatters,
        closed: inn.closed,
        balls: inn.balls.map((b) => ({
          code: b.code,
          label: b.label,
          value: b.value,
          kind: b.kind,
          legal: b.legal,
          strikerId: b.strikerId,
          bowlerId: b.bowlerId,
          skin: b.skin,
          over: b.over,
        })),
      })),
    };
    out.view = this.buildView(m);
    return out;
  }

  buildView(m) {
    const stats = m.innings.map((inn) => E.statsFor(inn, m.rules));
    const inn = m.innings[m.current];
    const view = {
      scores: this.teamScores(m),
      skinsWon: m.innings.length === 2 ? E.skinsWon(m) : [0, 0],
      result: m.stage === 'complete' ? m.result ?? E.resultText(m) : null,
      target: null,
      current: null,
      scorecard: m.innings.map((i, idx) => ({
        battingTeam: i.battingTeam,
        total: stats[idx].total,
        skinTotals: stats[idx].skinTotals,
        batting: stats[idx].bat,
        bowling: stats[idx].bowl,
      })),
    };
    if (inn) {
      const cs = stats[m.current];
      const thisOver = inn.balls
        .filter((b) => b.skin === inn.skin && b.over === inn.over)
        .map((b) => ({ code: b.code, label: b.label, value: b.value, kind: b.kind }));
      view.current = {
        battingTeam: inn.battingTeam,
        bowlingTeam: inn.battingTeam === 0 ? 1 : 0,
        total: cs.total,
        skin: inn.skin,
        over: inn.over,
        ballsLeft: E.currentBallsLeft(inn, m.rules),
        skinTotals: cs.skinTotals,
        thisOver,
      };
      if (m.current === 1 && m.innings[0]) {
        const first = stats[0].total;
        view.target = { runs: first + 1, need: Math.max(0, first + 1 - cs.total) };
      }
    }
    return view;
  }

  // ---------- who is who ----------

  roleOf(m, userId) {
    if (m.umpireId === userId) return 'umpire';
    for (const team of m.teams) if (team.players.some((p) => p.userId === userId)) return 'player';
    return 'spectator';
  }

  assertUmpire(m, user) {
    if (m.umpireId !== user.id) throw new ForbiddenException('Only the umpire of this match can do that.');
  }

  isBotControlled(m, player) {
    if (!player) return true;
    if (player.bot) return true;
    if (!player.userId) return true;
    if (!this.isOnline(m.id, player.userId)) return true;
    return (m.game.missed[player.id] ?? 0) >= 2;
  }

  // ---------- lobby ----------

  async join(user, { code, as = 'player', team }) {
    const m = await this.loadByCode(code);
    if (m.umpireId === user.id) return { matchId: m.id, role: 'umpire' };
    const existing = this.roleOf(m, user.id) === 'player';
    if (as === 'player' && m.stage === 'setup') {
      if (!existing || team !== undefined) this.joinTeam(m, user, team);
      return { matchId: m.id, role: 'player' };
    }
    if (existing) return { matchId: m.id, role: 'player' };
    return { matchId: m.id, role: 'spectator' };
  }

  joinTeam(m, user, teamIdx) {
    if (m.umpireId === user.id) throw new ForbiddenException('The umpire cannot play in their own match.');
    if (m.stage !== 'setup') throw new ConflictException('This match has already started. You can watch it instead.');
    let idx = teamIdx === 0 || teamIdx === 1 ? teamIdx : null;
    if (idx === null) {
      // Balance the teams when the player does not choose.
      idx = m.teams[0].players.length <= m.teams[1].players.length ? 0 : 1;
    }
    const mine = m.teams.flatMap((t) => t.players).find((p) => p.userId === user.id);
    if (mine && m.teams[idx].players.includes(mine)) return m;
    if (m.teams[idx].players.length >= MAX_TEAM_SIZE) throw new ConflictException('That team is full. Pick the other team.');
    for (const t of m.teams) t.players = t.players.filter((p) => p.userId !== user.id);
    m.teams[idx].players.push({ id: uid(), name: user.name, userId: user.id });
    if (!m.participants.includes(user.id)) m.participants.push(user.id);
    m.lastEvent = { label: `${user.name} joined ${m.teams[idx].name}`, ts: this.now() };
    return this.commit(m);
  }

  async setTeam(id, user, teamIdx) {
    const m = await this.load(id);
    return this.joinTeam(m, user, teamIdx);
  }

  async leaveTeam(id, user) {
    const m = await this.load(id);
    if (m.stage !== 'setup') throw new ConflictException('The match has already started.');
    for (const t of m.teams) t.players = t.players.filter((p) => p.userId !== user.id);
    m.participants = m.participants.filter((u) => u !== user.id);
    return this.commit(m);
  }

  async addBot(id, user, teamIdx, skill = 'normal') {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'setup') throw new ConflictException('Bots can only be added before the match starts.');
    if (teamIdx !== 0 && teamIdx !== 1) throw new BadRequestException('Pick a team.');
    if (m.teams[teamIdx].players.length >= MAX_TEAM_SIZE) throw new ConflictException('That team is full.');
    this.pushBot(m, teamIdx, skill);
    return this.commit(m);
  }

  pushBot(m, teamIdx, skill = 'normal') {
    const used = new Set(m.teams.flatMap((t) => t.players.map((p) => p.name)));
    let name = null;
    for (const n of BOT_NAMES) {
      if (!used.has(`Bot ${n}`)) {
        name = `Bot ${n}`;
        break;
      }
    }
    name ??= `Bot ${m.teams[teamIdx].players.length + 1}`;
    const safeSkill = P.BOT_SKILL[skill] ? skill : 'normal';
    m.teams[teamIdx].players.push({ id: uid(), name, bot: true, skill: safeSkill });
  }

  async fillBots(id, user, skill = 'normal') {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'setup') throw new ConflictException('Bots can only be added before the match starts.');
    const need = requiredPlayers(m);
    for (let t = 0; t < 2; t += 1) {
      while (m.teams[t].players.length < need) this.pushBot(m, t, skill);
    }
    m.lastEvent = { label: 'Teams filled with bots', ts: this.now() };
    return this.commit(m);
  }

  async removePlayer(id, user, playerId) {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'setup') throw new ConflictException('Players can only be removed before the match starts.');
    for (const t of m.teams) {
      const p = t.players.find((x) => x.id === playerId);
      if (p) {
        t.players = t.players.filter((x) => x.id !== playerId);
        if (p.userId) m.participants = m.participants.filter((u) => u !== p.userId);
      }
    }
    return this.commit(m);
  }

  async updateSettings(id, user, input) {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'setup') throw new ConflictException('Settings can only be changed before the match starts.');
    const s = normalizeSettings(input, {
      name: m.name,
      teamAName: m.teams[0].name,
      teamBName: m.teams[1].name,
      skins: m.skins,
      oversPerSkin: m.oversPerSkin,
      oversPerPlayer: m.oversPerPlayer,
      autoplay: m.game.autoplay,
    });
    m.name = s.name;
    m.teams[0].name = s.teamAName;
    m.teams[0].short = shortName(s.teamAName);
    m.teams[1].name = s.teamBName;
    m.teams[1].short = shortName(s.teamBName);
    m.skins = s.skins;
    m.oversPerSkin = s.oversPerSkin;
    m.oversPerPlayer = s.oversPerPlayer;
    m.rules.matchOversRequired = s.skins * s.oversPerSkin * 2;
    m.game.autoplay = s.autoplay;
    return this.commit(m);
  }

  // ---------- starting ----------

  async start(id, user) {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'setup') throw new ConflictException('This match has already started.');
    const need = requiredPlayers(m);
    for (const t of m.teams) {
      if (t.players.length < need) {
        throw new ConflictException(
          `${t.name} needs at least ${need} players (it has ${t.players.length}). Ask more people to join or add bots.`,
        );
      }
    }
    // People first, bots after, so real players bat and bowl first.
    for (const t of m.teams) {
      t.players = [...t.players.filter((p) => !p.bot), ...t.players.filter((p) => p.bot)];
    }
    m.tossWinner = this.rng() < 0.5 ? 0 : 1;
    m.tossDecision = this.rng() < 0.5 ? 'bat' : 'bowl';
    const battingIdx = E.battingTeamFromToss(m.tossWinner, m.tossDecision);
    m.innings = [E.newInnings(battingIdx)];
    m.current = 0;
    m.stage = 'openers';
    const batters = m.teams[battingIdx].players;
    const bowlers = m.teams[battingIdx === 0 ? 1 : 0].players;
    const started = E.startInningsPlayers(m, {
      strikerId: batters[0].id,
      nonStrikerId: batters[1].id,
      bowlerId: bowlers[0].id,
    });
    started.lastEvent = {
      label: `${started.teams[m.tossWinner].name} won the toss and chose to ${m.tossDecision}`,
      ts: this.now(),
    };
    started.game.missed = {};
    started.game.phase = 'toss';
    started.game.breakUntil = this.now() + this.delays.tossMs;
    this.cache.set(id, started);
    this.clearTimers(id);
    this.commit(started);
    if (started.game.autoplay) this.after(id, this.delays.tossMs, () => this.beginBall(id));
    else this.beginBall(id);
    return started;
  }

  // ---------- automatic picks ----------

  pickBowler(m) {
    const inn = m.innings[m.current];
    const team = m.teams[inn.battingTeam === 0 ? 1 : 0];
    const info = team.players.map((p, order) => ({
      p,
      order,
      used: E.bowlerOversUsed(inn, m.rules, p.id),
    }));
    const eligible = info.filter((x) => x.used < m.oversPerPlayer);
    const pool = eligible.length ? eligible : info;
    pool.sort((a, b) => {
      const aSame = a.p.id === inn.bowlerId ? 1 : 0;
      const bSame = b.p.id === inn.bowlerId ? 1 : 0;
      return a.used - b.used || aSame - bSame || a.order - b.order;
    });
    return { bowlerId: pool[0].p.id, relax: eligible.length === 0 };
  }

  pickPair(m) {
    const inn = m.innings[m.current];
    const team = m.teams[inn.battingTeam];
    const used = new Set([...inn.completedBatters, inn.strikerId, inn.nonStrikerId]);
    const free = team.players.filter((p) => !used.has(p.id));
    if (free.length < 2) throw new ConflictException('Not enough batters left for the next skin.');
    return [free[0].id, free[1].id];
  }

  /** Run an engine call with the bowler over limit lifted by one, if the roster runs out. */
  withRelax(m, relax, fn) {
    if (!relax) return fn(m);
    const original = m.oversPerPlayer;
    m.oversPerPlayer = original + 1;
    try {
      const next = fn(m);
      next.oversPerPlayer = original;
      return next;
    } finally {
      m.oversPerPlayer = original;
    }
  }

  // ---------- the ball loop ----------

  beginBall(id) {
    let m = this.cache.get(id);
    if (!m || m.stage !== 'live') return;
    this.clearTimers(id);
    const rt = this.runtime(id);
    const inn = m.innings[m.current];
    const bowler = playerById(m, inn.bowlerId);
    m.game.paused = false;
    m.game.ball = null;
    m.game.breakUntil = null;
    if (!m.game.autoplay) {
      m.game.phase = 'manual';
      this.commit(m);
      return;
    }
    m.game.phase = 'waiting_bowler';
    if (this.isBotControlled(m, bowler)) {
      rt.botArmed = true;
      m.game.turnDeadline = null;
      this.after(id, this.delays.botThink + Math.floor(this.rng() * 500), () => this.autoBowl(id));
    } else {
      m.game.turnDeadline = this.now() + this.delays.bowlTimeout;
      this.after(id, this.delays.bowlTimeout, () => this.bowlTimedOut(id));
    }
    this.commit(m);
  }

  bowlTimedOut(id) {
    const m = this.cache.get(id);
    if (!m || m.game.phase !== 'waiting_bowler') return;
    const bowler = playerById(m, m.innings[m.current].bowlerId);
    if (bowler) m.game.missed[bowler.id] = (m.game.missed[bowler.id] ?? 0) + 1;
    this.autoBowl(id);
  }

  autoBowl(id) {
    const m = this.cache.get(id);
    if (!m || m.game.phase !== 'waiting_bowler') return;
    this.release(id, P.botDelivery(this.rng));
  }

  /** A person on a phone picked their delivery. */
  async bowl(id, userId, delivery) {
    const m = await this.load(id);
    if (m.stage !== 'live' || m.game.phase !== 'waiting_bowler' || m.game.paused) {
      throw new ConflictException('The ball is not ready to be bowled.');
    }
    const bowler = playerById(m, m.innings[m.current].bowlerId);
    if (!bowler || bowler.userId !== userId) throw new ForbiddenException('It is not your turn to bowl.');
    if (!P.isDelivery(delivery)) throw new BadRequestException('Pick a speed, a line and a length.');
    m.game.missed[bowler.id] = 0;
    this.release(id, { kind: delivery.kind, line: delivery.line, length: delivery.length });
    return { ok: true };
  }

  release(id, delivery) {
    const m = this.cache.get(id);
    this.clearTimers(id);
    const rt = this.runtime(id);
    const inn = m.innings[m.current];
    const batter = playerById(m, inn.strikerId);
    const extra = P.rollExtra(this.rng, delivery.kind);
    const flightMs = P.FLIGHT_MS[delivery.kind];
    const releasedAt = this.now();
    const ball = {
      id: uid(),
      ...delivery,
      extra,
      releasedAt,
      flightMs,
      windows: P.windowsFor(delivery.kind),
      bowlerId: inn.bowlerId,
      batterId: inn.strikerId,
      swing: null,
    };
    m.game.phase = 'in_flight';
    m.game.ball = ball;
    m.game.turnDeadline = null;

    if (extra === 'W') {
      rt.pending = P.resolveBall({ delivery, extra, shot: null, err: null, rng: this.rng });
      this.after(id, flightMs + 150, () => this.applyPlayed(id));
    } else if (this.isBotControlled(m, batter)) {
      const sw = P.botSwing(delivery, batter?.skill ?? 'normal', this.rng);
      rt.pending = P.resolveBall({ delivery, extra, shot: sw.shot, err: sw.err, rng: this.rng });
      ball.swing = { shot: sw.shot, at: releasedAt + flightMs + sw.err };
      this.after(id, flightMs + 150, () => this.applyPlayed(id));
    } else {
      // Wait for the human to swing; if they never do the ball goes past.
      this.after(id, flightMs + ball.windows.ok + this.delays.graceMs, () => this.noSwing(id));
    }
    this.commit(m);
  }

  noSwing(id) {
    const m = this.cache.get(id);
    if (!m || m.game.phase !== 'in_flight' || m.game.ball?.swing) return;
    const ball = m.game.ball;
    const batter = playerById(m, ball.batterId);
    if (batter) m.game.missed[batter.id] = (m.game.missed[batter.id] ?? 0) + 1;
    this.runtime(id).pending = P.resolveBall({ delivery: ball, extra: ball.extra, shot: null, err: null, rng: this.rng });
    this.applyPlayed(id);
  }

  /** A person on a phone swung the bat. */
  async swing(id, userId, input, { rtt = 0 } = {}) {
    const m = await this.load(id);
    const ball = m.game.ball;
    if (m.stage !== 'live' || m.game.phase !== 'in_flight' || !ball || m.game.paused) {
      return { ok: true, ignored: true };
    }
    const batter = playerById(m, ball.batterId);
    if (!batter || batter.userId !== userId) throw new ForbiddenException('It is not your turn to bat.');
    if (!P.SHOTS.includes(input?.shot)) throw new BadRequestException('Pick a shot.');
    if (ball.swing || ball.extra === 'W') return { ok: true, ignored: true };

    const now = this.now();
    const observed = now - ball.releasedAt - Math.min(Math.max(Number(rtt) || 0, 0) / 2, 200);
    let elapsed = observed;
    const clientTs = Number(input.clientTs);
    if (Number.isFinite(clientTs)) {
      const claimed = clientTs - ball.releasedAt;
      // Trust the phone's own clock reading only when it roughly agrees with what the server saw.
      if (Math.abs(claimed - observed) <= 260) elapsed = claimed;
    }
    const err = elapsed - ball.flightMs;
    const outcome = P.resolveBall({ delivery: ball, extra: ball.extra, shot: input.shot, err, rng: this.rng });
    m.game.missed[batter.id] = 0;
    ball.swing = { shot: input.shot, at: ball.releasedAt + Math.max(0, Math.round(elapsed)) };
    // Cancel the "no swing" timer, remember the result, and show it when the ball reaches the bat.
    this.clearTimers(id);
    this.runtime(id).pending = outcome;
    const wait = Math.max(0, ball.releasedAt + ball.flightMs + 150 - now);
    this.after(id, wait, () => this.applyPlayed(id));
    this.commit(m);
    return { ok: true };
  }

  applyPlayed(id) {
    let m = this.cache.get(id);
    if (!m || m.game.phase !== 'in_flight') return;
    const rt = this.runtime(id);
    const ball = m.game.ball;
    const inn = m.innings[m.current];
    const outcome =
      rt.pending ?? P.resolveBall({ delivery: ball, extra: ball.extra, shot: null, err: null, rng: this.rng });
    const batter = playerById(m, inn.strikerId);
    const bowler = playerById(m, inn.bowlerId);

    const input = { code: outcome.code, extraRuns: outcome.extraRuns ?? 0, clientActionId: uid() };
    if (outcome.code === 'R') input.dismissalBatterId = inn.strikerId;
    if (outcome.code === 'N' && (outcome.extraRuns ?? 0) >= 1) input.changeStrike = true;

    m = E.applyBall(m, input);
    const placed = m.innings[m.current].balls.at(-1);
    const words = P.describeOutcome(outcome, {
      batterName: batter?.name ?? 'The batter',
      bowlerName: bowler?.name ?? 'The bowler',
    });
    m.game.lastResult = {
      id: uid(),
      code: outcome.code,
      label: placed.label,
      value: placed.value,
      headline: words.headline,
      text: words.text,
      timing: outcome.timing,
      shot: outcome.shot ?? null,
      delivery: { kind: ball.kind, line: ball.line, length: ball.length, extra: ball.extra },
      batterId: batter?.id ?? null,
      bowlerId: bowler?.id ?? null,
      ts: this.now(),
    };
    m.game.phase = 'result';
    m.game.ball = null;
    this.cache.set(id, m);
    this.clearTimers(id);
    this.commit(m);
    this.after(id, this.delays.resultMs, () => this.progress(id));
  }

  // ---------- moving the match forward ----------

  /** Looks at where the match is and does whatever comes next. Safe to call at any time. */
  progress(id) {
    let m = this.cache.get(id);
    if (!m) return;
    this.clearTimers(id);
    const autoplay = m.game.autoplay;
    for (let guard = 0; guard < 8; guard += 1) {
      if (m.stage === 'complete') {
        m.game.phase = 'complete';
        m.game.ball = null;
        m.result = E.resultText(m);
        this.commit(m);
        return;
      }
      if (m.stage === 'innings-break') {
        m.game.phase = 'innings_break';
        m.game.ball = null;
        if (autoplay) {
          m.game.breakUntil = this.now() + this.delays.inningsBreakMs;
          this.commit(m);
          this.after(id, this.delays.inningsBreakMs, () => this.startSecondInnings(id));
        } else {
          this.commit(m);
          this.startSecondInnings(id);
        }
        return;
      }
      const inn = m.innings[m.current];
      if (E.isInningsComplete(m, inn)) {
        m = E.endInnings(m);
        this.cache.set(id, m);
        continue;
      }
      if (E.isSkinComplete(m, inn)) {
        const [a, b] = this.pickPair(m);
        const pick = this.pickBowler(m);
        m = this.withRelax(m, pick.relax, (x) => E.endSkin(x, { strikerId: a, nonStrikerId: b, bowlerId: pick.bowlerId }));
        this.cache.set(id, m);
        if (autoplay) return this.startBreak(id, 'skin_break', this.delays.skinBreakMs);
        continue;
      }
      if (E.isOverComplete(inn, m.rules)) {
        const pick = this.pickBowler(m);
        m = this.withRelax(m, pick.relax, (x) => E.endOver(x, pick.bowlerId, 0));
        this.cache.set(id, m);
        if (autoplay) return this.startBreak(id, 'over_break', this.delays.overBreakMs);
        continue;
      }
      this.beginBall(id);
      return;
    }
    this.recover(id);
  }

  startBreak(id, phase, ms) {
    const m = this.cache.get(id);
    m.game.phase = phase;
    m.game.ball = null;
    m.game.breakUntil = this.now() + ms;
    this.commit(m);
    this.after(id, ms, () => this.beginBall(id));
  }

  startSecondInnings(id) {
    let m = this.cache.get(id);
    if (!m || m.stage !== 'innings-break') return;
    const inn = m.innings[m.current];
    const batters = m.teams[inn.battingTeam].players;
    const bowlers = m.teams[inn.battingTeam === 0 ? 1 : 0].players;
    m = E.startInningsPlayers(m, {
      strikerId: batters[0].id,
      nonStrikerId: batters[1].id,
      bowlerId: bowlers[0].id,
    });
    m.game.missed = {};
    this.cache.set(id, m);
    this.progress(id);
  }

  // ---------- umpire controls ----------

  async pause(id, user) {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage === 'setup' || m.stage === 'complete') throw new ConflictException('The match is not running.');
    if (m.game.paused) return m;
    this.clearTimers(id);
    m.game.paused = true;
    m.game.ball = null;
    m.game.phase = 'paused';
    m.game.breakUntil = null;
    m.lastEvent = { label: 'Match paused by the umpire', ts: this.now() };
    return this.commit(m);
  }

  async resumePlay(id, user) {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (!m.game.paused) return m;
    m.game.paused = false;
    m.lastEvent = { label: 'Match resumed', ts: this.now() };
    this.progress(id);
    return this.cache.get(id);
  }

  async undo(id, user) {
    let m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'live' && m.stage !== 'innings-break') throw new ConflictException('There is nothing to undo right now.');
    if (m.stage === 'innings-break') throw new ConflictException('Undo is not available during the innings break.');
    this.clearTimers(id);
    m = E.undoLastBall(m);
    m.game.ball = null;
    m.game.lastResult = null;
    this.cache.set(id, m);
    if (m.game.paused) {
      m.game.phase = 'paused';
      return this.commit(m);
    }
    this.progress(id);
    return this.cache.get(id);
  }

  async extraBall(id, user) {
    let m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'live') throw new ConflictException('The match is not live.');
    if (!['paused', 'result', 'waiting_bowler', 'manual'].includes(m.game.phase)) {
      throw new ConflictException('Pause the match first, then add the extra ball.');
    }
    m = E.applyBall(m, { code: 'REBALL', clientActionId: uid() });
    this.cache.set(id, m);
    if (m.game.phase === 'result') {
      this.clearTimers(id);
      this.commit(m);
      this.after(id, 900, () => this.progress(id));
    } else {
      this.commit(m);
    }
    return m;
  }

  async scoreManual(id, user, input) {
    let m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'live') throw new ConflictException('The match is not live.');
    if (m.game.autoplay && !m.game.paused) throw new ConflictException('Pause the match before scoring by hand.');
    const code = String(input?.code ?? '');
    if (!MANUAL_CODES.has(code)) throw new BadRequestException('Unknown ball type.');
    const extraRuns = Math.max(0, Math.min(11, Math.round(Number(input.extraRuns) || 0)));
    const payload = { code, extraRuns, clientActionId: uid() };
    if (code === 'R') payload.dismissalBatterId = input.dismissalBatterId;
    if (typeof input.changeStrike === 'boolean') payload.changeStrike = input.changeStrike;
    m = E.applyBall(m, payload);
    const placed = m.innings[m.current].balls.at(-1);
    m.game.lastResult = {
      id: uid(),
      code,
      label: placed.label,
      value: placed.value,
      headline: placed.label.toUpperCase(),
      text: `Umpire: ${placed.label}`,
      timing: 'none',
      shot: null,
      delivery: null,
      batterId: placed.strikerId,
      bowlerId: placed.bowlerId,
      ts: this.now(),
    };
    this.cache.set(id, m);
    if (m.game.autoplay) {
      // Paused: record it and wait for the umpire to resume.
      this.commit(m);
    } else {
      this.commit(m);
      this.progress(id);
    }
    return this.cache.get(id);
  }

  async swapStrike(id, user) {
    let m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'live') throw new ConflictException('The match is not live.');
    m = E.swapStrike(m);
    this.cache.set(id, m);
    return this.commit(m);
  }

  async setBowler(id, user, playerId) {
    let m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage !== 'live') throw new ConflictException('The match is not live.');
    if (['in_flight', 'result'].includes(m.game.phase)) {
      throw new ConflictException('Pause the match or wait for the next over to change the bowler.');
    }
    const inn = m.innings[m.current];
    m = E.correctCurrentOverBowler(m, inn.bowlerId, playerId);
    this.cache.set(id, m);
    this.commit(m);
    if (m.game.phase === 'waiting_bowler') this.beginBall(id);
    return this.cache.get(id);
  }

  async endEarly(id, user) {
    const m = await this.load(id);
    this.assertUmpire(m, user);
    if (m.stage === 'setup') throw new ConflictException('The match has not started yet.');
    if (m.stage === 'complete') return m;
    this.clearTimers(id);
    for (const inn of m.innings) inn.closed = true;
    m.stage = 'complete';
    m.game.phase = 'complete';
    m.game.ball = null;
    m.game.paused = false;
    m.result = 'Match ended early by the umpire';
    m.lastEvent = { label: 'Match ended by the umpire', ts: this.now() };
    return this.commit(m);
  }

  // ---------- presence ----------

  /** A person connected or disconnected: a bowler who just left should be replaced by a bot quickly. */
  onPresence(id) {
    const m = this.cache.get(id);
    if (!m || m.game.phase !== 'waiting_bowler' || m.game.paused) return;
    const rt = this.runtime(id);
    if (rt.botArmed) return;
    const bowler = playerById(m, m.innings[m.current].bowlerId);
    if (this.isBotControlled(m, bowler)) {
      rt.botArmed = true;
      this.after(id, this.delays.botThink, () => this.autoBowl(id));
    }
  }
}
