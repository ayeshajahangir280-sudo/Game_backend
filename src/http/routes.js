import express from 'express';
import cors from 'cors';
import { HttpError, UnauthorizedException } from '../errors.js';
import { config } from '../config.js';

export function makeApp({ svc, auth }) {
  const app = express();
  app.use(cors({ origin: config.corsOrigin }));
  app.use(express.json({ limit: '100kb' }));
  const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).then((r) => r !== undefined && res.json(r)).catch(next);
  const guard = async (req, _res, next) => {
    const t = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const u = t ? await auth.verify(t) : null;
    if (!u) return next(new UnauthorizedException('Please sign in again.'));
    req.user = u;
    next();
  };
  const snap = (m, user) => ({ ...svc.snapshot(m), me: { id: user.id, role: svc.roleOf(m, user.id) } });
  const withMe = (fn) => h(async (req) => snap(await fn(req), req.user));

  app.get('/health', (_q, r) => r.json({ ok: true, time: Date.now() }));
  app.post('/auth/register', h((q) => auth.register(q.body)));
  app.post('/auth/login', h((q) => auth.login(q.body)));
  app.post('/auth/google', h((q) => auth.google(q.body)));
  app.get('/me', guard, h((q) => auth.publicUser(q.user)));

  app.get('/matches', guard, h((q) => svc.listFor(q.user)));
  app.post('/matches', guard, withMe((q) => svc.create(q.user, q.body)));
  app.post('/matches/practice', guard, withMe((q) => svc.createPractice(q.user, q.body)));
  app.post('/matches/join', guard, h(async (q) => {
    const r = await svc.join(q.user, q.body);
    return { matchId: r.matchId, role: r.role };
  }));
  // Public by code: anyone can watch, signed in or not.
  app.get('/watch/:code', h(async (q) => svc.getByCode(q.params.code)));
  app.get('/matches/:id', guard, withMe((q) => svc.load(q.params.id)));

  const id = (q) => q.params.id;
  app.post('/matches/:id/team', guard, withMe(async (q) => svc.setTeam(id(q), q.user, q.body.team)));
  app.post('/matches/:id/leave', guard, withMe(async (q) => svc.leaveTeam(id(q), q.user)));
  app.post('/matches/:id/settings', guard, withMe(async (q) => svc.updateSettings(id(q), q.user, q.body)));
  app.post('/matches/:id/bot', guard, withMe(async (q) => svc.addBot(id(q), q.user, q.body.team, q.body.skill)));
  app.post('/matches/:id/fill-bots', guard, withMe(async (q) => svc.fillBots(id(q), q.user, q.body.skill)));
  app.post('/matches/:id/remove', guard, withMe(async (q) => svc.removePlayer(id(q), q.user, q.body.playerId)));
  app.post('/matches/:id/start', guard, withMe(async (q) => svc.start(id(q), q.user)));
  app.post('/matches/:id/pause', guard, withMe(async (q) => svc.pause(id(q), q.user)));
  app.post('/matches/:id/resume', guard, withMe(async (q) => svc.resumePlay(id(q), q.user)));
  app.post('/matches/:id/undo', guard, withMe(async (q) => svc.undo(id(q), q.user)));
  app.post('/matches/:id/extra-ball', guard, withMe(async (q) => svc.extraBall(id(q), q.user)));
  app.post('/matches/:id/score', guard, withMe(async (q) => svc.scoreManual(id(q), q.user, q.body)));
  app.post('/matches/:id/swap-strike', guard, withMe(async (q) => svc.swapStrike(id(q), q.user)));
  app.post('/matches/:id/bowler', guard, withMe(async (q) => svc.setBowler(id(q), q.user, q.body.playerId)));
  app.post('/matches/:id/end', guard, withMe(async (q) => svc.endEarly(id(q), q.user)));
  app.post('/matches/:id/bowl', guard, h((q) => svc.bowl(id(q), q.user.id, q.body)));
  app.post('/matches/:id/swing', guard, h((q) => svc.swing(id(q), q.user.id, q.body, { rtt: q.body.rtt })));

  app.use((err, _q, res, _n) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });
  return app;
}
