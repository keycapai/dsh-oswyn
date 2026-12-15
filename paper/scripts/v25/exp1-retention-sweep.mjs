#!/usr/bin/env node
/**
 * OSWYN v2.5 · cost sensitivity to the prefix-retention constant.
 *
 * WHY: the published +15% cost figure is a pure function of exp1's 0.975 retention factor.
 * This re-runs exp1 with the MEASURED decode/summary/call/omission constants and sweeps
 * only the retention factor, so the paper can show how much of the cost claim is assumption.
 *
 * Usage: node paper/scripts/v25/exp1-retention-sweep.mjs paper/data/v25/exp3-derived-primary-il.json
 * Writes paper/data/v25/exp1-retention-sweep.json
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const derivedPath = process.argv[2];
if (!derivedPath) {
  process.stderr.write('usage: exp1-retention-sweep.mjs <exp3-derived.json>\n');
  process.exit(1);
}
const cal = JSON.parse(fs.readFileSync(derivedPath, 'utf8')).calibration;
const SWEEP = (process.env.OSWYN_RETENTION_SWEEP || '1.0,0.975,0.95,0.90,0.858,0.80').split(',').map(Number);

const decode = Math.round(cal.decodeTokPerSec || 60);
const summaryTok = Math.max(8, Math.round(cal.impliedSummaryTokens || 40));
const callTok = Math.max(4, Math.round(cal.impliedCallTokens || 20));
const omit = (v, dflt) => (Number.isFinite(v) ? v : dflt);

const baseEnv = {
  ...process.env,
  OSWYN_DECODE_TPS: String(decode),
  OSWYN_DECODE_SWEEP: String(decode),
  OSWYN_SUMMARY_TOK_MIN: String(Math.max(8, Math.round(summaryTok * 0.75))),
  OSWYN_SUMMARY_TOK_MAX: String(Math.round(summaryTok * 1.25)),
  OSWYN_CALL_TOK_MIN: String(Math.max(4, Math.round(callTok * 0.6))),
  OSWYN_CALL_TOK_MAX: String(Math.round(callTok * 1.4)),
  OSWYN_OMIT_STD_NT: String(omit(cal.omitStandardNonThink, 0)),
  OSWYN_OMIT_CF_NT: String(omit(cal.omitTurboNonThink, 0)),
  OSWYN_OMIT_STD_T: String(omit(cal.omitStandardThink, 0)),
  OSWYN_OMIT_CF_T: String(omit(cal.omitTurboThink, 0.04)),
  OSWYN_TURBO_OVERHEAD: String(Math.max(0, cal.turboPromptOverheadTokens || 26)),
};

const rows = [];
for (const retention of SWEEP) {
  const outFile = `/tmp/exp1-ret-${retention}.json`;
  const r = spawnSync(process.execPath, ['paper/scripts/v25/exp1-turbo-replay-benchmark.mjs'], {
    env: { ...baseEnv, OSWYN_CF_RETENTION: String(retention), OSWYN_OUT: outFile },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (r.status !== 0) { process.stderr.write(`retention=${retention} failed\n`); continue; }
  const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  const pick = (policy, thinkingRatio) => data.matrix.find((m) => m.policy === policy && m.thinkingRatio === thinkingRatio && m.workload === 'prod_mixed');
  const hybrid = pick('TURBO_HYBRID', 0);
  const pure = pick('TURBO_PURE', 1);
  rows.push({
    retention,
    hybridProdMixed: hybrid ? { timeDeltaPct: hybrid.timeDeltaPct, usdDeltaPct: hybrid.usdDeltaPct, cacheHitRatePct: hybrid.cacheHitRatePct } : null,
    pureThink100: pure ? { timeDeltaPct: pure.timeDeltaPct, usdDeltaPct: pure.usdDeltaPct } : null,
  });
  process.stderr.write(`retention=${retention} hybridΔt=${hybrid ? hybrid.timeDeltaPct : '?'}% hybridΔ$=${hybrid ? hybrid.usdDeltaPct : '?'}%\n`);
}

const out = {
  schema: 'oswyn-v25-retention-sweep/1',
  source: derivedPath,
  constants: { decode, summaryTok, callTok, overheadTokens: cal.turboPromptOverheadTokens },
  at: new Date().toISOString(),
  rows,
};
fs.writeFileSync('paper/data/v25/exp1-retention-sweep.json', JSON.stringify(out, null, 2));
process.stderr.write('wrote paper/data/v25/exp1-retention-sweep.json\n');