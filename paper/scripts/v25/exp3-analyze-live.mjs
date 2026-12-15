#!/usr/bin/env node
/**
 * OSWYN v2.5 · live exp3 analyser.
 *
 * Turns a raw exp3-live-*.json trace into the numbers the paper needs:
 *   1. per-arm microstructure (TTFT, decode rate, call dispatch, summary tail, cache),
 *   2. reconstructed wall-clock for each tool-latency class from the SAME measured
 *      trace (no re-simulation), via  step_std = end + L  and
 *      step_turbo = callDone + max(L, end - callDone)  ->  saved = min(tail, L),
 *   3. the calibration constants exp1 previously assumed (decode rate, token budgets,
 *      prefix retention, omission rates), now measured.
 *
 * Usage: node paper/scripts/v25/exp3-analyze-live.mjs <trace.json> [out.json]
 */
import fs from 'node:fs';
import path from 'node:path';

const PRICE = { uncached: 0.150 / 1e6, cached: 0.003 / 1e6, output: 0.600 / 1e6 };
const WORKLOADS = [
  { id: 'fast_local', label: '快速本地工具 (150ms)', toolMs: 150 },
  { id: 'standard_swe', label: '常规 SWE 工具 (800ms)', toolMs: 800 },
  { id: 'heavy_ci', label: '重型构建/测试 (2500ms)', toolMs: 2500 },
  { id: 'prod_mixed', label: '生产混合分布 (150/800/2500ms)', toolMs: null }
];

const src = process.argv[2];
if (!src) { process.stderr.write('usage: exp3-analyze-live.mjs <trace.json> [out.json]\n'); process.exit(1); }
const trace = JSON.parse(fs.readFileSync(src, 'utf8'));

const median = (xs) => {
  const a = [...xs].filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const round = (x, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? null : Number(x.toFixed(d)));
const range = (xs) => {
  const a = [...xs].filter((x) => Number.isFinite(x));
  return a.length ? [Math.round(Math.min(...a)), Math.round(Math.max(...a))] : null;
};

function armStats(arm) {
  const all = arm.rows.filter((r) => !r.error);
  // Older traces predate the `truncated` flag; infer it from the finish reason so
  // a max-token artefact is never mis-read as model forgetting.
  const isTrunc = (r) => r.truncated === true || (r.truncated === undefined && r.finish === 'length');
  const ok = all.filter((r) => !isTrunc(r));
  const tr = all.filter((r) => isTrunc(r));
  const decode = ok.map((r) => {
    const span = (r.endMs - r.ttftMs) / 1000;
    return span > 0 && r.completionTokens ? r.completionTokens / span : null;
  });
  const tails = ok.filter((r) => r.hasCall).map((r) => r.endMs - r.callDoneMs);
  const summarySpans = ok.filter((r) => r.summaryStartMs && r.summaryDoneMs).map((r) => r.summaryDoneMs - r.summaryStartMs);
  const retain = [];
  for (let i = 1; i < ok.length; i += 1) {
    // A new seed restarts the same 8-turn script, so cached[i]/prompt[i-1] across a seed
    // boundary measures "did the provider remember an identical prompt", not retention.
    if (ok[i].seed !== ok[i - 1].seed) continue;
    const prev = ok[i - 1].promptTokens;
    const cached = ok[i].cachedTokens;
    if (prev && cached !== null && cached !== undefined) retain.push(cached / prev);
  }
  const prompt = ok.reduce((n, r) => n + (r.promptTokens || 0), 0);
  const cached = ok.reduce((n, r) => n + (r.cachedTokens || 0), 0);
  const completion = ok.reduce((n, r) => n + (r.completionTokens || 0), 0);
  const uncached = Math.max(0, prompt - cached);
  const cost = uncached * PRICE.uncached + cached * PRICE.cached + completion * PRICE.output;
  const decodeMed = median(decode);
  return {
    id: arm.id,
    label: arm.label,
    turbo: arm.turbo,
    think: arm.think,
    effort: arm.effort,
    turns: ok.length,
    truncatedTurns: tr.length,
    ttftMs: round(median(ok.map((r) => r.ttftMs)), 0),
    decodeTokPerSec: round(decodeMed, 1),
    decodeRange: range(decode),
    callDispatchMs: round(median(ok.filter((r) => r.hasCall).map((r) => r.callDoneMs)), 0),
    tailAfterCallMs: round(median(tails), 0),
    tailRange: range(tails),
    summaryMs: round(median(summarySpans), 0),
    summaryRange: range(summarySpans),
    endMs: round(median(ok.map((r) => r.endMs)), 0),
    summaryCompliance: ok.length ? round(ok.filter((r) => r.hasSummary).length / ok.length, 4) : null,
    callCompliance: ok.length ? round(ok.filter((r) => r.hasCall).length / ok.length, 4) : null,
    cacheHitRatio: prompt ? round(cached / prompt, 4) : null,
    prefixRetention: round(median(retain), 4),
    promptTokens: prompt,
    cachedTokens: cached,
    completionTokens: completion,
    costUsd: round(cost, 4),
    thinkTokensMedian: round(median(ok.map((r) => r.reasoningTokens || 0)), 0),
    rows: ok
  };
}

// A run with SEEDS > 1 writes one record per (arm, seed) that all share the same id.
// Keying by id without merging silently keeps only the last seed, so merge first.
function mergeSeededArms(list) {
  const map = new Map();
  for (const a of list) {
    if (!map.has(a.id)) map.set(a.id, { ...a, rows: [] });
    map.get(a.id).rows.push(...(a.rows || []));
  }
  for (const a of map.values()) a.rows.sort((x, y) => (x.seed - y.seed) || (x.turn - y.turn));
  return [...map.values()];
}

const arms = mergeSeededArms(trace.arms || []).map(armStats);
const byId = Object.fromEntries(arms.map((a) => [a.id, a]));

function reconstruct(pairLabel, stdId, turId, toolMsFn) {
  const std = byId[stdId];
  const tur = byId[turId];
  if (!std || !tur) return null;
  const keyOf = (r) => `${r.seed}:${r.turn}`;
  const turByStep = new Map(tur.rows.map((r) => [keyOf(r), r]));
  let stdWall = 0;
  let turWall = 0;
  let n = 0;
  for (const s of std.rows) {
    const t = turByStep.get(keyOf(s));
    if (!t) continue;
    // Step index, not array index: every seed must replay the same workload pattern.
    const L = toolMsFn(s.turn - 1);
    // Dispatch happens when the [NEXT_CALL: ...] token run completes; anything the
    // arm still streams after that point overlaps with the tool. This is the paper's
    // own step model (ttft + pre-call work + call + max(tail, tool)), now driven by
    // measured timestamps instead of assumed token counts.
    const sDispatch = s.hasCall ? s.callDoneMs : s.endMs;
    const sTail = Math.max(0, s.endMs - sDispatch);
    const tDispatch = t.hasCall ? t.callDoneMs : t.endMs;
    const tTail = Math.max(0, t.endMs - tDispatch);
    stdWall += sDispatch + Math.max(sTail, L);
    turWall += tDispatch + Math.max(tTail, L);
    n += 1;
  }
  return {
    pair: pairLabel,
    turns: n,
    standardWalkMs: Math.round(stdWall),
    turboWallMs: Math.round(turWall),
    deltaMs: Math.round(turWall - stdWall),
    deltaPct: stdWall ? round(((turWall - stdWall) / stdWall) * 100, 2) : null
  };
}

const reconstructTable = [];
for (const w of WORKLOADS) {
  // The mixed class must actually mix: sampling u = (i%10+0.5)/10 over 8 turns never
  // reaches the >=0.8 bucket, so the 2500ms step would silently disappear. Use a fixed
  // stratified pattern that holds the 40/40/20 split over every 10 turns instead.
  const MIXED_PATTERN = [150, 800, 150, 2500, 800, 150, 800, 2500, 150, 800];
  const fn = w.toolMs !== null ? () => w.toolMs : ((i) => MIXED_PATTERN[i % MIXED_PATTERN.length]);
  for (const [label, stdId, turId] of [['NON_THINK', 'STANDARD_NON_THINK', 'TURBO_NON_THINK'], ['THINK', 'STANDARD_THINK', 'TURBO_PURE_THINK']]) {
    const rec = reconstruct(`${label}/${w.id}`, stdId, turId, fn);
    if (rec) reconstructTable.push({ ...rec, workload: w.id, workloadLabel: w.label, mode: label, toolMs: w.toolMs });
  }
}

const nt = byId.STANDARD_NON_THINK;
const tt = byId.TURBO_NON_THINK;
// The Turbo system prompt is longer than the Standard one; exp1 charges a fixed 38-token
// overhead per step. Derive it from the recorded prompt text instead of assuming it.
const sysCharsOf = (id) => {
  const arm = (trace.arms || []).find((a) => a.id === id);
  return arm && arm.systemPromptChars ? arm.systemPromptChars : null;
};
const stdSys = sysCharsOf('STANDARD_NON_THINK');
const turSys = sysCharsOf('TURBO_NON_THINK');
// Some routes report prompt-cache hits only for an EXACT prompt repeat, which makes the
// within-conversation retention ratio unmeasurable (0/0). Record which regime we are in so
// the paper never presents "no signal" as "no penalty".
const observedCached = arms.reduce((n, a) => n + (a.rows || []).reduce((m, r) => m + (r.cachedTokens || 0), 0), 0);
const retentionObservable = Boolean(nt && tt && nt.prefixRetention && tt.prefixRetention);
const calib = {
  decodeTokPerSec: nt ? nt.decodeTokPerSec : null,
  impliedSummaryTokens: nt && nt.summaryMs && nt.decodeTokPerSec ? round((nt.summaryMs * nt.decodeTokPerSec) / 1000, 1) : null,
  // Call tokens must come from the CALL-FIRST arm: there the marker is the first thing
  // emitted, so dispatch time minus TTFT is the call's own decode span. In the standard
  // arm the same span also contains the summary, which would inflate the estimate.
  impliedCallTokens: tt && tt.callDispatchMs && tt.decodeTokPerSec ? round(((tt.callDispatchMs - tt.ttftMs) * tt.decodeTokPerSec) / 1000, 1) : null,
  observedSummaryMs: nt ? nt.summaryMs : null,
  observedTailAfterCallMs: tt ? tt.tailAfterCallMs : null,
  prefixRetentionStandard: nt ? nt.prefixRetention : null,
  prefixRetentionTurbo: tt ? tt.prefixRetention : null,
  // Both exp1's 0.975 and this ratio are RELATIVE quantities (call-first vs summary-first);
  // comparing either to an absolute cache hit ratio would be a category error.
  prefixRetentionRatioTurboOverStandard: nt && tt && nt.prefixRetention ? round(tt.prefixRetention / nt.prefixRetention, 4) : null,
  cacheTelemetry: observedCached === 0 ? 'none-observed' : (retentionObservable ? 'prefix-granular' : 'exact-repeat-only'),
  turboPromptOverheadTokens: stdSys && turSys ? Math.round((turSys - stdSys) / 4) : null,
  omitStandardNonThink: nt ? round(1 - nt.summaryCompliance, 4) : null,
  omitTurboNonThink: tt ? round(1 - tt.summaryCompliance, 4) : null,
  omitStandardThink: byId.STANDARD_THINK ? round(1 - byId.STANDARD_THINK.summaryCompliance, 4) : null,
  omitTurboThink: byId.TURBO_PURE_THINK ? round(1 - byId.TURBO_PURE_THINK.summaryCompliance, 4) : null
};

const out = {
  schema: 'oswyn-v25-exp3-derived/v1',
  source: path.basename(src),
  model: trace.model,
  gateway: trace.gateway,
  turns: trace.turns,
  generatedAt: new Date().toISOString(),
  arms: arms.map(({ rows, ...rest }) => rest),
  reconstruct: reconstructTable,
  calibration: calib
};
const dest = process.argv[3] || path.join(path.dirname(src), `exp3-derived-${path.basename(src, '.json').replace('exp3-live-', '')}.json`);
fs.writeFileSync(dest, JSON.stringify(out, null, 2));
const ASSUMED = {
  decodeTokPerSec: 60,
  summaryTok: '55-100',
  callTok: '35-80',
  omitNonThink: '1.5% / 4.5%',
  omitThink: '2.5% / 22.0%',
  prefixRetentionCallFirst: 0.975
};
const assumptionRows = [
  ['解码速率 (tok/s)', ASSUMED.decodeTokPerSec, calib.decodeTokPerSec],
  ['总结 token 预算', ASSUMED.summaryTok, calib.impliedSummaryTokens],
  ['调用 token 预算', ASSUMED.callTok, calib.impliedCallTokens],
  ['非思考遗漏率 (先总结 / 先调用)', ASSUMED.omitNonThink, `${(calib.omitStandardNonThink * 100).toFixed(1)}% / ${(calib.omitTurboNonThink * 100).toFixed(1)}%`],
  ['思考遗漏率 (先总结 / 先调用)', ASSUMED.omitThink, `${(calib.omitStandardThink * 100).toFixed(1)}% / ${(calib.omitTurboThink * 100).toFixed(1)}%`],
  ['调用优先/先总结 前缀保持比', ASSUMED.prefixRetentionCallFirst, calib.prefixRetentionRatioTurboOverStandard ?? '不可测（该路由仅精确重复命中）']
];

const pct = (x) => (x === null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(2)}%`);
const lines = [];
lines.push(`### 实测微观结构 · ${trace.model}（每条臂 ${trace.turns} 轮 × ${trace.seeds || 1} 种子，已剔除截断轮）`);
lines.push('');
lines.push('| 臂 | TTFT | 解码速率 | 调用可派发 | 调用后尾巴 | 总结生成 | 缓存命中 | 总结合规 | 截断轮 |');
lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const a of arms) {
  lines.push(`| ${a.id} | ${a.ttftMs} ms | ${a.decodeTokPerSec} tok/s | ${a.callDispatchMs} ms | ${a.tailAfterCallMs} ms | ${a.summaryMs} ms | ${(a.cacheHitRatio * 100).toFixed(1)}% | ${(a.summaryCompliance * 100).toFixed(1)}% | ${a.truncatedTurns} |`);
}
lines.push('');
lines.push('### 由同一实测轨迹重建的墙钟时长');
lines.push('');
lines.push('| 模式 | 工具负载 | STANDARD | TURBO | Δ |');
lines.push('| --- | --- | --- | --- | --- |');
for (const r of reconstructTable) {
  lines.push(`| ${r.mode} | ${r.workloadLabel} | ${(r.standardWalkMs / 1000).toFixed(2)} s | ${(r.turboWallMs / 1000).toFixed(2)} s | ${pct(r.deltaPct)} |`);
}
lines.push('');
lines.push('### 供 exp1 复算的实测标定常量');
lines.push('```json');
lines.push(JSON.stringify(calib, null, 2));
lines.push('```');
lines.push('');
lines.push('### 论文假设 vs 实测');
lines.push('');
lines.push('| 常量 | 论文假设 | 实测 |');
lines.push('| --- | --- | --- |');
for (const [k, a, m] of assumptionRows) lines.push(`| ${k} | ${a} | ${m} |`);
process.stdout.write(`${lines.join('\n')}\n`);
process.stderr.write(`wrote ${dest}\n`);
