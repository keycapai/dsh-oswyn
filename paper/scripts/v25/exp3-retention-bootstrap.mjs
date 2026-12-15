#!/usr/bin/env node
/**
 * OSWYN v2.5 · prefix-retention bootstrap.
 *
 * A single median ratio hides how little 24 turns can say. This resamples the
 * within-conversation cached/previous-prompt samples and reports a 95% interval, so the
 * paper can state whether a measured retention ratio is distinguishable from 1.0.
 *
 * Usage: node paper/scripts/v25/exp3-retention-bootstrap.mjs paper/data/v25/exp3-live-primary*.json
 */
import fs from 'node:fs';
import path from 'node:path';

const files = process.argv.slice(2).filter((f) => f.endsWith('.json'));
if (!files.length) {
  process.stderr.write('usage: exp3-retention-bootstrap.mjs <exp3-live-*.json>...\n');
  process.exit(1);
}

const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : null;
};

function mergedRows(trace) {
  const map = new Map();
  for (const arm of trace.arms) {
    if (!map.has(arm.id)) map.set(arm.id, []);
    map.get(arm.id).push(...(arm.rows || []).filter((r) => !r.truncated && !r.error));
  }
  for (const rows of map.values()) rows.sort((x, y) => (x.seed - y.seed) || (x.turn - y.turn));
  return map;
}

// cached[i]/prompt[i-1] INSIDE one seed only: a new seed replays the same script, so its
// first turn is an exact-prompt hit that says nothing about within-conversation retention.
function retentionSamples(rows) {
  const out = [];
  for (let i = 1; i < rows.length; i += 1) {
    if (rows[i].seed !== rows[i - 1].seed) continue;
    const prev = rows[i - 1].promptTokens;
    const cached = rows[i].cachedTokens;
    if (prev && cached !== null && cached !== undefined) out.push(cached / prev);
  }
  return out;
}

const BOOT = Number(process.env.OSWYN_BOOT || 4000);
function ratioCI(std, tur, rng) {
  const ratios = [];
  for (let k = 0; k < BOOT; k += 1) {
    const bs = Array.from({ length: std.length }, () => std[Math.floor(rng() * std.length)]);
    const bt = Array.from({ length: tur.length }, () => tur[Math.floor(rng() * tur.length)]);
    const ms = median(bs);
    const mt = median(bt);
    if (ms > 0) ratios.push(mt / ms);
  }
  ratios.sort((x, y) => x - y);
  return {
    low: ratios.length ? +ratios[Math.floor(ratios.length * 0.025)].toFixed(3) : null,
    high: ratios.length ? +ratios[Math.floor(ratios.length * 0.975)].toFixed(3) : null,
  };
}

// Deterministic xorshift so the archived interval is reproducible.
function rngFactory(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

const out = { schema: 'oswyn-v25-retention-bootstrap/1', bootstraps: BOOT, at: new Date().toISOString(), runs: [] };
for (const file of files) {
  const trace = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = mergedRows(trace);
  const std = retentionSamples(rows.get('STANDARD_NON_THINK') || []);
  const tur = retentionSamples(rows.get('TURBO_NON_THINK') || []);
  if (!std.length || !tur.length) continue;
  const ci = ratioCI(std, tur, rngFactory(12345));
  const ratio = +(median(tur) / median(std)).toFixed(3);
  const span = { n: std.length, medianStandard: +median(std).toFixed(3), medianTurbo: +median(tur).toFixed(3), ratio, ci95: [ci.low, ci.high], includesUnity: ci.low <= 1 && ci.high >= 1 };
  out.runs.push({ file: path.basename(file), tag: trace.tag, ...span });
  process.stderr.write(`${path.basename(file)}: ratio=${ratio} CI95=[${ci.low},${ci.high}] includesUnity=${span.includesUnity}\n`);
}
out.verdict = out.runs.every((r) => r.includesUnity)
  ? 'no-run-distinguishable-from-unity'
  : (out.runs.some((r) => r.ratio < 1) ? 'mixed' : 'above-unity');
fs.writeFileSync('paper/data/v25/exp3-retention-bootstrap.json', JSON.stringify(out, null, 2));
process.stderr.write(`wrote paper/data/v25/exp3-retention-bootstrap.json (verdict: ${out.verdict})\n`);