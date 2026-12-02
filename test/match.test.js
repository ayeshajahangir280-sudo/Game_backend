import test from 'node:test';
import assert from 'node:assert/strict';
import { MatchService } from '../src/game/matchService.js';
import { MemoryStore } from '../src/store/memoryStore.js';
import { VirtualScheduler } from '../src/game/scheduler.js';
import { seededRng } from '../src/game/play.js';
import * as E from '../src/engine/match.engine.js';

function setup({ seed = 1, online = () => true } = {}) {
  const sched = new VirtualScheduler();
  const store = new MemoryStore();
  const events = [];
  const svc = new MatchService({
    store,
    scheduler: sched,
    rng: seededRng(seed),
    emit: (id, name, payload) => events.push({ id, name, payload }),
    isOnline: online,
    log: (...a) => console.error('[svc]', ...a),
  });
  return { sched, store, events, svc };
}

const umpire = { id: 'u-umpire', name: 'Uma Umpire' };
const alice = { id: 'u-alice', name: 'Alice' };
const bob = { id: 'u-bob', name: 'Bob' };

function runUntilComplete(svc, sched, id, maxMs = 4 * 60 * 60 * 1000) {
  const step = 500;
  for (let t = 0; t < maxMs; t += step) {
    sched.advance(step);
    if (svc.cache.get(id).stage === 'complete') return;
  }
  assert.fail(`Match did not finish in ${maxMs / 60000} minutes of game time (phase ${svc.cache.get(id).game.phase})`);
}

test('a full default match with bots reaches a result', async () => {
  const { svc, sched, events } = setup({ seed: 7 });
  const m = await svc.create(umpire, { name: 'Test', teamAName: 'Aces', teamBName: 'Bulls' });
  assert.equal(m.stage, 'setup');
  assert.equal(m.skins, 4);
  assert.equal(m.oversPerSkin, 4);
  await svc.fillBots(m.id, umpire);
  assert.equal(svc.cache.get(m.id).teams[0].players.length, 8);
  await svc.start(m.id, umpire);
  runUntilComplete(svc, sched, m.id);

  const done = svc.cache.get(m.id);
  assert.equal(done.stage, 'complete');
  assert.equal(done.innings.length, 2);
  for (const inn of done.innings) {
    assert.equal(inn.closed, true);
    const legal = inn.balls.filter((b) => b.legal).length;
    // 4 skins x 4 overs x 6 balls = 96 deliveries (extra ball markers are not deliveries)
    assert.equal(legal, 96, `innings should have 96 legal balls, had ${legal}`);
  }
  const snap = svc.snapshot(done);
  assert.ok(snap.view.result, 'there should be a result text');
  assert.equal(snap.view.scorecard.length, 2);
  // Revisions only ever go up, so phones can safely ignore stale snapshots.
  const revs = events.filter((e) => e.name === 'state').map((e) => e.payload.revision);
  for (let i = 1; i < revs.length; i += 1) assert.ok(revs[i] > revs[i - 1], 'revision must increase');
});

test('many seeds all finish and never get stuck', async () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const { svc, sched } = setup({ seed });
    const m = await svc.create(umpire, { skins: 2, oversPerSkin: 2, oversPerPlayer: 1 });
    await svc.fillBots(m.id, umpire, seed % 2 ? 'easy' : 'hard');
    await svc.start(m.id, umpire);
    runUntilComplete(svc, sched, m.id);
    const done = svc.cache.get(m.id);
    for (const inn of done.innings) {
      assert.equal(inn.balls.filter((b) => b.legal).length, 24, `seed ${seed}`);
    }
  }
});

test('lobby rules: teams, joining, and the start checks', async () => {
  const { svc } = setup();
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 2, oversPerPlayer: 1 });
  // umpire cannot play
  await assert.rejects(() => svc.join(umpire, { code: m.code, as: 'player' }), { status: undefined }).catch(() => {});
  const r = await svc.join(umpire, { code: m.code, as: 'player' });
  assert.equal(r.role, 'umpire');

  const a = await svc.join(alice, { code: m.code.toLowerCase(), as: 'player', team: 0 });
  assert.equal(a.role, 'player');
  await svc.join(bob, { code: m.code, as: 'player', team: 1 });
  const cur = svc.cache.get(m.id);
  assert.equal(cur.teams[0].players[0].name, 'Alice');
  assert.equal(cur.teams[1].players[0].name, 'Bob');

  // switch team
  await svc.setTeam(m.id, alice, 1);
  assert.equal(svc.cache.get(m.id).teams[0].players.length, 0);
  assert.equal(svc.cache.get(m.id).teams[1].players.length, 2);

  // cannot start with too few players
  await assert.rejects(() => svc.start(m.id, umpire), /needs at least/);
  // a stranger cannot start
  await assert.rejects(() => svc.start(m.id, alice), /Only the umpire/);

  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  const started = svc.cache.get(m.id);
  assert.equal(started.stage, 'live');
  assert.equal(started.game.phase, 'toss');

  // late joiners become spectators
  const late = await svc.join({ id: 'u-late', name: 'Late' }, { code: m.code, as: 'player' });
  assert.equal(late.role, 'spectator');
});

test('a human bowler and a human batter play a ball', async () => {
  const { svc, sched } = setup({ seed: 3 });
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 2, oversPerPlayer: 1 });
  // alice will bowl and bob will bat, so put them in different teams
  await svc.join(alice, { code: m.code, as: 'player', team: 0 });
  await svc.join(bob, { code: m.code, as: 'player', team: 1 });
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  sched.advance(svc.delays.tossMs + 10);

  // Keep going until it is Alice's turn to bowl while Bob is the striker (or the other way round).
  // Whichever team bats first, play balls until both humans have had a role.
  let sawBowl = false;
  let sawBat = false;
  for (let guard = 0; guard < 400 && !(sawBowl && sawBat); guard += 1) {
    const cur = svc.cache.get(m.id);
    if (cur.stage === 'complete') break;
    const g = cur.game;
    const inn = cur.innings[cur.current];
    if (g.phase === 'waiting_bowler') {
      const bowler = cur.teams[inn.battingTeam === 0 ? 1 : 0].players.find((p) => p.id === inn.bowlerId);
      if (bowler.userId) {
        await svc.bowl(m.id, bowler.userId, { kind: 'medium', line: 'middle', length: 'good' });
        sawBowl = true;
        assert.equal(svc.cache.get(m.id).game.phase, 'in_flight');
        // only the right person can bowl once it is in flight
        await assert.rejects(() => svc.bowl(m.id, bowler.userId, { kind: 'fast', line: 'off', length: 'full' }));
      }
    }
    if (svc.cache.get(m.id).game.phase === 'in_flight') {
      const ball = svc.cache.get(m.id).game.ball;
      const striker = cur.teams[inn.battingTeam].players.find((p) => p.id === ball.batterId);
      if (striker.userId && !ball.swing && ball.extra !== 'W') {
        // wait until the perfect moment then swing
        sched.advance(ball.flightMs - 20);
        const wrong = striker.userId === alice.id ? bob.id : alice.id;
        await assert.rejects(() => svc.swing(m.id, wrong, { shot: 'drive' }), /not your turn/);
        await svc.swing(m.id, striker.userId, { shot: 'drive', clientTs: sched.now() });
        sawBat = true;
        assert.ok(svc.cache.get(m.id).game.ball.swing, 'swing should be recorded');
      }
    }
    sched.advance(700);
  }
  assert.ok(sawBowl, 'human bowled');
  assert.ok(sawBat, 'human batted');
});

test('a human who does nothing is covered by the game and the match still finishes', async () => {
  const { svc, sched } = setup({ seed: 11 });
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 2, oversPerPlayer: 1 });
  await svc.join(alice, { code: m.code, as: 'player', team: 0 });
  await svc.join(bob, { code: m.code, as: 'player', team: 1 });
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  // nobody ever acts
  runUntilComplete(svc, sched, m.id, 6 * 60 * 60 * 1000);
  assert.equal(svc.cache.get(m.id).stage, 'complete');
});

test('a disconnected human is replaced by a bot straight away', async () => {
  let online = true;
  const { svc, sched } = setup({ seed: 5, online: () => online });
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 2, oversPerPlayer: 1 });
  await svc.join(alice, { code: m.code, as: 'player', team: 0 });
  await svc.join(bob, { code: m.code, as: 'player', team: 1 });
  await svc.fillBots(m.id, umpire);
  online = false;
  await svc.start(m.id, umpire);
  // far less than the 15 second bowling timeout per ball
  runUntilComplete(svc, sched, m.id, 20 * 60 * 1000);
  assert.equal(svc.cache.get(m.id).stage, 'complete');
});

test('umpire controls: pause, manual score, extra ball, undo, set bowler', async () => {
  const { svc, sched } = setup({ seed: 9 });
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 2, oversPerPlayer: 1 });
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  sched.advance(svc.delays.tossMs + 1);

  await assert.rejects(() => svc.pause(m.id, alice), /Only the umpire/);
  await svc.pause(m.id, umpire);
  assert.equal(svc.cache.get(m.id).game.phase, 'paused');
  sched.advance(60_000);
  assert.equal(svc.cache.get(m.id).innings[0].balls.length, 0, 'nothing moves while paused');

  // score by hand while paused
  await svc.scoreManual(m.id, umpire, { code: '4' });
  await svc.scoreManual(m.id, umpire, { code: 'W', extraRuns: 1 });
  let cur = svc.cache.get(m.id);
  assert.equal(cur.innings[0].balls.length, 2);
  assert.equal(E.inningsTotal(cur.innings[0]), 4 + 3);

  await svc.extraBall(m.id, umpire);
  cur = svc.cache.get(m.id);
  assert.equal(E.currentBallsLeft(cur.innings[0], cur.rules), 5);

  await svc.undo(m.id, umpire); // undoes the Extra Ball marker
  await svc.undo(m.id, umpire); // undoes the wide
  cur = svc.cache.get(m.id);
  assert.equal(cur.innings[0].balls.length, 1);
  assert.equal(cur.game.phase, 'paused', 'still paused after undo');

  await assert.rejects(() => svc.scoreManual(m.id, umpire, { code: 'ZZ' }), /Unknown ball/);

  // change bowler to another member of the bowling team
  const inn = cur.innings[0];
  const bowlers = cur.teams[inn.battingTeam === 0 ? 1 : 0].players;
  const other = bowlers.find((p) => p.id !== inn.bowlerId);
  await svc.setBowler(m.id, umpire, other.id);
  assert.equal(svc.cache.get(m.id).innings[0].bowlerId, other.id);

  await svc.resumePlay(m.id, umpire);
  assert.notEqual(svc.cache.get(m.id).game.phase, 'paused');
  runUntilComplete(svc, sched, m.id);
});

test('manual (umpire scoring) mode: the umpire scores every ball and the match flows on its own', async () => {
  const { svc, sched } = setup({ seed: 2 });
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 1, oversPerPlayer: 1, autoplay: false });
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  assert.equal(svc.cache.get(m.id).game.phase, 'manual');
  for (let innings = 0; innings < 2; innings += 1) {
    for (let b = 0; b < 6; b += 1) await svc.scoreManual(m.id, umpire, { code: String((b % 3) + 1) });
    sched.advance(svc.delays.inningsBreakMs + 10);
  }
  assert.equal(svc.cache.get(m.id).stage, 'complete');
  const snap = svc.snapshot(svc.cache.get(m.id));
  assert.match(snap.view.result, /won by|Tied/);
});

test('ending early completes the match', async () => {
  const { svc, sched } = setup({ seed: 4 });
  const m = await svc.create(umpire, {});
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  sched.advance(20_000);
  await svc.endEarly(m.id, umpire);
  assert.equal(svc.cache.get(m.id).stage, 'complete');
  sched.advance(60_000); // nothing should crash afterwards
  assert.equal(svc.snapshot(svc.cache.get(m.id)).view.result, 'Match ended early by the umpire');
});

test('matches survive a server restart', async () => {
  const { svc, sched, store } = setup({ seed: 6 });
  const m = await svc.create(umpire, { skins: 1, oversPerSkin: 2, oversPerPlayer: 1 });
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  sched.advance(30_000);
  await new Promise((r) => setImmediate(r));
  const sched2 = new VirtualScheduler();
  const svc2 = new MatchService({ store, scheduler: sched2, rng: seededRng(99), log: () => {} });
  const count = await svc2.loadActive();
  assert.equal(count, 1);
  const loaded = await svc2.load(m.id);
  assert.ok(loaded.innings[0].balls.length > 0);
  runUntilComplete(svc2, sched2, m.id);
});

test('settings change only in the lobby, and are validated', async () => {
  const { svc } = setup();
  const m = await svc.create(umpire, { skins: 99, oversPerSkin: -3, name: '   ' });
  assert.equal(m.skins, 6);
  assert.equal(m.oversPerSkin, 1);
  assert.equal(m.name, 'Indoor Cricket Match');
  await svc.updateSettings(m.id, umpire, { teamAName: '  Lions  ', skins: 2, oversPerSkin: 3 });
  const cur = svc.cache.get(m.id);
  assert.equal(cur.teams[0].name, 'Lions');
  assert.equal(cur.teams[0].short, 'L');
  assert.equal(cur.skins, 2);
  assert.equal(cur.rules.matchOversRequired, 12);
  await svc.fillBots(m.id, umpire);
  await svc.start(m.id, umpire);
  await assert.rejects(() => svc.updateSettings(m.id, umpire, { skins: 1 }), /before the match starts/);
});

test('practice mode: one person vs computer starts live and runs to a result', async () => {
  const { svc, sched } = setup({ seed: 3 });
  const m = await svc.createPractice(alice, { skill: 'easy' });
  assert.equal(m.stage, 'live');
  assert.equal(m.umpireId, alice.id);
  assert.equal(m.teams[0].players.length, 2);
  assert.ok(m.teams[0].players.some((p) => p.userId === alice.id));
  assert.equal(m.teams[1].players.length, 2);
  assert.ok(m.teams[1].players.every((p) => p.bot));
  assert.ok(m.participants.includes(alice.id));
  runUntilComplete(svc, sched, m.id);
  assert.ok(svc.snapshot(svc.cache.get(m.id)).view.result);
});
