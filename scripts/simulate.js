// Quick balance check: plays many balls with bots and prints the spread of results.
// Usage: node scripts/simulate.js [balls] [skill]
import * as P from '../src/game/play.js';

const balls = Number(process.argv[2] ?? 100000);
const skill = process.argv[3] ?? 'normal';
const rng = P.seededRng(12345);
const counts = {};
let runs = 0;
let timingCounts = {};
for (let i = 0; i < balls; i += 1) {
  const delivery = P.botDelivery(rng);
  const extra = P.rollExtra(rng, delivery.kind);
  const swing = P.botSwing(delivery, skill, rng);
  const out = P.resolveBall({ delivery, extra, shot: swing.shot, err: swing.err, rng });
  counts[out.code] = (counts[out.code] ?? 0) + 1;
  timingCounts[out.timing] = (timingCounts[out.timing] ?? 0) + 1;
  if (/^\d+$/.test(out.code)) runs += Number(out.code);
  else if (out.code === 'W' || out.code === 'N') runs += 2 + (out.extraRuns ?? 0);
  else runs -= 5;
}
const pct = (n) => ((n / balls) * 100).toFixed(1) + '%';
console.log(`Bot skill: ${skill}, balls: ${balls}`);
for (const [code, n] of Object.entries(counts).sort()) console.log(`  ${code.padEnd(3)} ${pct(n)}`);
console.log('Timing:', Object.entries(timingCounts).map(([k, v]) => `${k} ${pct(v)}`).join(', '));
console.log(`Average net runs per ball: ${(runs / balls).toFixed(2)}  (per 16-over innings of 96 balls: ${((runs / balls) * 96).toFixed(0)})`);
