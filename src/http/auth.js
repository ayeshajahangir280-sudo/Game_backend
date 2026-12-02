import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { config } from '../config.js';
import { BadRequestException, UnauthorizedException, ConflictException } from '../errors.js';

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email });
const sign = (u) => jwt.sign({ sub: u.id }, config.jwtSecret, { expiresIn: '60d' });

export function makeAuth(store) {
  const session = (u) => ({ token: sign(u), user: publicUser(u) });
  return {
    async register({ name, email, password }) {
      const e = String(email ?? '').trim().toLowerCase();
      const n = String(name ?? '').trim().replace(/\s+/g, ' ').slice(0, 30);
      if (!n) throw new BadRequestException('Enter your name.');
      if (!/^\S+@\S+\.\S+$/.test(e)) throw new BadRequestException('Enter a valid email.');
      if (String(password ?? '').length < 6) throw new BadRequestException('Password must be at least 6 characters.');
      if (await store.findUserByEmail(e)) throw new ConflictException('That email is already registered. Sign in instead.');
      const u = await store.createUser({ id: randomUUID(), name: n, email: e, passwordHash: await bcrypt.hash(password, 10), createdAt: Date.now() });
      return session(u);
    },
    async login({ email, password }) {
      const u = await store.findUserByEmail(String(email ?? '').trim().toLowerCase());
      if (!u?.passwordHash || !(await bcrypt.compare(String(password ?? ''), u.passwordHash))) {
        throw new UnauthorizedException('Wrong email or password.');
      }
      return session(u);
    },
    async google({ idToken }) {
      if (!idToken) throw new BadRequestException('Missing Google token.');
      const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
      if (!r.ok) throw new UnauthorizedException('Google sign-in failed.');
      const info = await r.json();
      if (config.googleClientIds.length && !config.googleClientIds.includes(info.aud)) {
        throw new UnauthorizedException('Google sign-in is not set up for this app.');
      }
      const email = String(info.email ?? '').toLowerCase();
      let u = (await store.findUserByGoogle(info.sub)) ?? (email ? await store.findUserByEmail(email) : null);
      if (u && !u.googleSub) u = await store.updateUser(u.id, { googleSub: info.sub });
      if (!u) {
        u = await store.createUser({ id: randomUUID(), name: String(info.name ?? email.split('@')[0] ?? 'Player').slice(0, 30), email, googleSub: info.sub, createdAt: Date.now() });
      }
      return session(u);
    },
    async verify(token) {
      try {
        const { sub } = jwt.verify(token, config.jwtSecret);
        return (await store.findUserById(sub)) ?? null;
      } catch {
        return null;
      }
    },
    publicUser,
  };
}
