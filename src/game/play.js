// Ball-by-ball play rules for the online indoor cricket game.
// Pure functions only (no network, no timers) so everything here is easy to test.

export const KINDS = ['fast', 'medium', 'spin'];
export const LINES = ['off', 'middle', 'leg'];
export const LENGTHS = ['short', 'good', 'full'];
export const SHOTS = ['defend', 'drive', 'pull', 'sweep', 'loft'];

// How long the ball takes to reach the batter (ms). Slower deliveries give more time to think.
export const FLIGHT_MS = { fast: 1100, medium: 1450, spin: 1800 };

// Timing windows around the perfect contact moment (ms). Wide on purpose so phones feel fair.
const BASE_WINDOWS = {
  fast: { perfect: 70, good: 150, ok: 260 },
  medium: { perfect: 85, good: 185, ok: 300 },
  spin: { perfect: 95, good: 200, ok: 330 },
};
const COMFORT = 1.2;

export function windowsFor(kind) {
  const w = BASE_WINDOWS[kind] ?? BASE_WINDOWS.medium;
  return {
    perfect: Math.round(w.perfect * COMFORT),
    good: Math.round(w.good * COMFORT),
    ok: Math.round(w.ok * COMFORT),
  };
}

const LEN_FIT = {
  defend: { full: 0.85, good: 0.85, short: 0.8 },
  drive: { full: 1, good: 0.62, short: 0.15 },
  pull: { full: 0.12, good: 0.5, short: 1 },
  sweep: { full: 0.45, good: 0.9, short: 0.6 },
  loft: { full: 0.9, good: 0.7, short: 0.4 },
};
const LINE_FIT = {
  defend: { off: 0.9, middle: 1, leg: 0.9 },
  drive: { off: 1, middle: 0.88, leg: 0.5 },
  pull: { off: 0.45, middle: 0.85, leg: 1 },
  sweep: { off: 0.5, middle: 0.8, leg: 1 },
  loft: { off: 0.85, middle: 1, leg: 0.85 },
};
const KIND_FIT = {
  defend: { fast: 1, medium: 1, spin: 1 },
  drive: { fast: 1, medium: 1, spin: 0.85 },
  pull: { fast: 0.9, medium: 1, spin: 0.7 },
  sweep: { fast: 0.55, medium: 0.8, spin: 1 },
  loft: { fast: 0.85, medium: 1, spin: 1 },
};
const AGGRESSION = { defend: 0, drive: 0.55, pull: 0.65, sweep: 0.5, loft: 1 };
const TIMING_FACTOR = { perfect: 1, good: 0.8, early: 0.55, late: 0.55 };

// Chance the ball beats the bat and hits the stumps.
const STUMP_LINE = { middle: 0.55, off: 0.3, leg: 0.22 };
const STUMP_KIND = { fast: 1.15, medium: 1, spin: 0.95 };

const WIDE_CHANCE = { fast: 0.05, medium: 0.03, spin: 0.025 };
const NOBALL_CHANCE = { fast: 0.03, medium: 0.02, spin: 0.01 };

export function isDelivery(d) {
  return (
    d &&
    KINDS.includes(d.kind) &&
    LINES.includes(d.line) &&
    LENGTHS.includes(d.length)
  );
}

export function shotSuit(shot, delivery) {
  const len = LEN_FIT[shot]?.[delivery.length] ?? 0.5;
  const line = LINE_FIT[shot]?.[delivery.line] ?? 0.5;
  const kind = KIND_FIT[shot]?.[delivery.kind] ?? 0.8;
  return len * line * kind;
}

/** 'W' wide, 'N' no ball, or null for a fair delivery. Decided when the ball is released. */
export function rollExtra(rng, kind) {
  const r = rng();
  if (r < (WIDE_CHANCE[kind] ?? 0.03)) return 'W';
  if (r < (WIDE_CHANCE[kind] ?? 0.03) + (NOBALL_CHANCE[kind] ?? 0.02)) return 'N';
  return null;
}

/** err = (tap time - perfect contact time) in ms. null err means no tap at all. */
export function timingClass(err, kind) {
  if (err === null || err === undefined) return 'none';
  const w = windowsFor(kind);
  const a = Math.abs(err);
  if (a <= w.perfect) return 'perfect';
  if (a <= w.good) return 'good';
  if (a <= w.ok) return err < 0 ? 'early' : 'late';
  return 'miss';
}

function noise(rng, amount) {
  return (rng() + rng() + rng() - 1.5) * (amount / 0.75);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Decide what happens on a ball.
 *  delivery: {kind, line, length}
 *  extra: 'W' | 'N' | null  (rolled at release)
 *  shot: one of SHOTS or null when the batter did not swing
 *  err: timing error in ms, or null when there was no swing
 * Returns { code, extraRuns, runs, timing, quality, edge }.
 *  code is an indoor engine ball code: '0'..'6', 'W', 'N', 'B', 'C', 'S', 'R'.
 */
export function resolveBall({ delivery, extra, shot, err, rng }) {
  if (extra === 'W') {
    return { code: 'W', extraRuns: 0, runs: 0, timing: 'none', quality: 0, shot: null };
  }

  const swung = Boolean(shot) && err !== null && err !== undefined;
  const timing = swung ? timingClass(err, delivery.kind) : 'none';
  const base = { shot: swung ? shot : null, timing };

  let result;
  if (!swung || timing === 'miss') {
    // The batter was beaten (or never swung).
    const p = (STUMP_LINE[delivery.line] ?? 0.3) * (STUMP_KIND[delivery.kind] ?? 1);
    if (rng() < p) result = { code: 'B', runs: 0, quality: 0 };
    else if (delivery.kind === 'spin' && swung && rng() < 0.1) result = { code: 'S', runs: 0, quality: 0 };
    else result = { code: '0', runs: 0, quality: 0 };
  } else {
    const suit = shotSuit(shot, delivery);
    const quality = clamp(suit * TIMING_FACTOR[timing] + noise(rng, 0.05), 0, 1);
    let pEdge = (1 - suit) * 0.3;
    if (timing === 'early' || timing === 'late') pEdge += 0.09;
    if (shot === 'loft') pEdge += (1 - quality) * 0.25;
    if (shot === 'defend') pEdge *= 0.35;
    pEdge = clamp(pEdge, 0, 0.55);
    if (rng() < pEdge) {
      result = { code: 'C', runs: 0, quality };
    } else {
      const aggr = AGGRESSION[shot];
      // Fielders take a little off the shot now and then, so no two balls are the same.
      const p = quality * (0.25 + 0.75 * aggr) + noise(rng, 0.03) - rng() * 0.14;
      let runs;
      if (p < 0.14) runs = 0;
      else if (p < 0.26) runs = 1;
      else if (p < 0.38) runs = 2;
      else if (p < 0.5) runs = 3;
      else if (p < 0.7) runs = 4;
      else runs = aggr >= 0.65 && quality > 0.85 ? 6 : 4;
      if ((runs === 2 || runs === 3) && rng() < 0.035) {
        result = { code: 'R', runs: 0, quality };
      } else {
        result = { code: String(runs), runs, quality };
      }
    }
  }

  if (extra === 'N') {
    // A no ball: the batter keeps the runs they hit but cannot be out (except run out).
    const runs = /^\d+$/.test(result.code) ? Number(result.code) : 0;
    return { ...base, code: 'N', extraRuns: runs, runs, quality: result.quality };
  }
  return { ...base, ...result, extraRuns: 0 };
}

const SHOT_NAMES = { defend: 'defends', drive: 'drives', pull: 'pulls', sweep: 'sweeps', loft: 'lofts' };

export function describeOutcome(outcome, ctx) {
  const batter = ctx.batterName;
  const bowler = ctx.bowlerName;
  const shot = outcome.shot ? SHOT_NAMES[outcome.shot] : null;
  const t = outcome.timing;
  switch (outcome.code) {
    case 'W':
      return { headline: 'WIDE', text: `${bowler} sprays it wide.` };
    case 'N':
      return {
        headline: 'NO BALL',
        text: outcome.extraRuns > 0 ? `No ball, and ${batter} hits ${outcome.extraRuns}.` : `${bowler} oversteps. No ball.`,
      };
    case 'B':
      return { headline: 'BOWLED', text: `${bowler} knocks over the stumps. ${batter} is bowled.` };
    case 'S':
      return { headline: 'STUMPED', text: `${batter} is beaten by the spin and stumped.` };
    case 'C':
      return { headline: 'CAUGHT', text: `${batter} ${shot ?? 'plays'} it in the air and is caught.` };
    case 'R':
      return { headline: 'RUN OUT', text: `${batter} is run out going for a quick run.` };
    case '0':
      return {
        headline: 'DOT BALL',
        text: shot ? `${batter} ${shot} but finds no gap.` : `${batter} lets it go. Dot ball.`,
      };
    case '4':
      return { headline: 'FOUR', text: `${t === 'perfect' ? 'Perfect timing! ' : ''}${batter} ${shot} to the boundary.` };
    case '6':
      return { headline: 'SIX', text: `${batter} ${shot} it high and long for six!` };
    default:
      return { headline: `${outcome.code} RUN${outcome.code === '1' ? '' : 'S'}`, text: `${batter} ${shot} for ${outcome.code}.` };
  }
}

// ----- Bots -----

export const BOT_SKILL = {
  easy: { timingSd: 230, shotNoise: 0.7 },
  normal: { timingSd: 150, shotNoise: 0.4 },
  hard: { timingSd: 100, shotNoise: 0.2 },
};

export function botDelivery(rng) {
  const pick = (items, weights) => {
    let r = rng() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < items.length; i += 1) {
      r -= weights[i];
      if (r <= 0) return items[i];
    }
    return items[items.length - 1];
  };
  return {
    kind: pick(KINDS, [0.4, 0.35, 0.25]),
    line: pick(LINES, [0.4, 0.35, 0.25]),
    length: pick(LENGTHS, [0.25, 0.45, 0.3]),
  };
}

export function botSwing(delivery, skill, rng) {
  const cfg = BOT_SKILL[skill] ?? BOT_SKILL.normal;
  let best = 'defend';
  let bestScore = -1;
  for (const shot of SHOTS) {
    const score = shotSuit(shot, delivery) * (0.6 + 0.4 * (0.4 + AGGRESSION[shot])) + noise(rng, cfg.shotNoise);
    if (score > bestScore) {
      bestScore = score;
      best = shot;
    }
  }
  // noise() has a standard deviation of about 0.67 x its argument, so scale up to hit timingSd.
  const err = Math.round(noise(rng, cfg.timingSd * 1.5));
  return { shot: best, err };
}

// ----- Random numbers -----

/** Small seedable generator so tests can replay a match exactly. */
export function seededRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
