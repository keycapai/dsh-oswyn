#!/usr/bin/env node
/**
 * OSWYN v2.5 · live-calibration driver.
 *
 * Takes the derived exp3 artefact (measured on a real gateway) and re-runs the two
 * offline experiments with measured constants instead of the published assumptions,
 * writing them to separate files so the published baseline stays intact.
 *
 * Usage: node paper/scripts/v25/run-live-calibration.mjs paper/data/v25/exp3-derived-primary.json
 *
 * Produces:
 *   paper/data/v25/exp1-turbo-replay-livecal.json
 *   paper/data/v25/exp2-turbo-pipeline-livecal.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const derivedPath = process.argv[2];
if (!derivedPath) {
  process.stderr.write('usage: run-live-calibration.mjs <exp3-derived.json>\n');
  process.exit(1);
}
const derived = JSON.parse(fs.readFileSync(derivedPath, 'utf8'));
const cal = derived.calibration;

// Design-point medians of exp2's fixed step table, used only to map measured
// milliseconds back onto that table's 800-1200ms / 300-450ms scale.
const EXP2_SUMMARY_DESIGN_MS = 925;
const EXP2_CALL_DESIGN_MS = 360;

const summaryTok = Math.max(8, Math.round(cal.impliedSummaryTokens || 40));
const callTok = Math.max(4, Math.round(cal.impliedCallTokens || 20));
const decode = Math.round(cal.decodeTokPerSec || 60);
const summaryMs = cal.observedSummaryMs || Math.round((summaryTok / decode) * 1000);
const callMs = Math.round((callTok / decode) * 1000);

const omit = (v, dflt) => (Number.isFinite(v) ? v : dflt);
// The measured retention ratio is NOT distinguishable from 1.0: 0.858 with a 95% CI of
// [0.712, 1.256] in the interleaved run, 1.074 [0.765, 1.366] in the serial run. Feeding the
// point estimate into exp1 would bake an unproven 14% penalty into the headline cost, so the
// calibration point is 1.0 (no measurable loss). The whole band is published separately in
// exp1-retention-sweep.json; do not hide it here.
const retention = 1;

const exp1Env = {
  ...process.env,
  OSWYN_DECODE_TPS: String(decode),
  OSWYN_DECODE_SWEEP: `60,100,${decode}`,
  OSWYN_SUMMARY_TOK_MIN: String(Math.max(8, Math.round(summaryTok * 0.75))),
  OSWYN_SUMMARY_TOK_MAX: String(Math.round(summaryTok * 1.25)),
  OSWYN_CALL_TOK_MIN: String(Math.max(4, Math.round(callTok * 0.6))),
  OSWYN_CALL_TOK_MAX: String(Math.round(callTok * 1.4)),
  OSWYN_OMIT_STD_NT: String(omit(cal.omitStandardNonThink, 0.015)),
  OSWYN_OMIT_CF_NT: String(omit(cal.omitTurboNonThink, 0.045)),
  // Thinking-mode omission now comes from the live trace too (0/24 and 1/24). A single
  // failure is still a weak estimate, but substituting the published 22% would contradict
  // the measurement the paper is reporting, so use the observed rate and keep the caveat in
  // the text rather than in the constant.
  OSWYN_OMIT_STD_T: String(omit(cal.omitStandardThink, 0.025)),
  OSWYN_OMIT_CF_T: String(omit(cal.omitTurboThink, 0.22)),
  OSWYN_CF_RETENTION: String(retention),
  OSWYN_TURBO_OVERHEAD: String(Math.max(0, cal.turboPromptOverheadTokens || 38)),
  OSWYN_OUT: path.join('paper', 'data', 'v25', 'exp1-turbo-replay-livecal.json')
};

const exp2Env = {
  ...process.env,
  OSWYN_SUMMARY_SCALE: String((summaryMs / EXP2_SUMMARY_DESIGN_MS).toFixed(3)),
  OSWYN_CALL_SCALE: String((callMs / EXP2_CALL_DESIGN_MS).toFixed(3)),
  OSWYN_OUT: path.join('paper', 'data', 'v25', 'exp2-turbo-pipeline-livecal.json')
};

process.stderr.write(`[calib] decode=${decode} tok/s summary=${summaryTok} tok (${summaryMs}ms) call=${callTok} tok (${callMs}ms) retention=${retention}\n`);

const runs = [
  ['paper/scripts/v25/exp1-turbo-replay-benchmark.mjs', exp1Env],
  ['paper/scripts/v25/exp2-turbo-pipeline-harness.mjs', exp2Env]
];
for (const [script, env] of runs) {
  process.stderr.write(`[calib] running ${script}\n`);
  const r = spawnSync(process.execPath, [script], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) {
    process.stderr.write(`[calib] ${script} failed with ${r.status}\n`);
    process.exit(r.status || 1);
  }
}
process.stderr.write('[calib] done\n');