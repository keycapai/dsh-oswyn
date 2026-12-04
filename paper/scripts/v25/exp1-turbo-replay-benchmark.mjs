#!/usr/bin/env node
/**
 * OSWYN v2.5 Experiment 1: Real-Corpus 293-Session Turbo Pipeline Replay Benchmark.
 *
 * Grounded in real production datasets from OSWYN v2.4:
 *   - 293 real production sessions / 6,793 turns (paper/data/v24/expB-transcript-curves.json)
 *   - 6,576 production API billing calls & KV-cache survival curve (expA-billing-cache-survival.json)
 *   - Live DeepSeek 4.1 Flash cold-prefill TTFT regression (expC-ttft-live.json)
 *
 * Compares 4 execution policies across tool-latency regimes, decode speeds, and thinking ratios:
 *   1. STANDARD         (v2.4 Summary-First, turboMode=false)
 *   2. TURBO_HYBRID     (v2.5 Call-First on non-thinking, Summary-First on thinking, awaitSummary=true)
 *   3. TURBO_PURE       (v2.5 Call-First always — even during thinking, awaitSummary=true)
 *   4. TURBO_OPTIMISTIC (v2.5 Call-First + non-blocking next send, awaitSummary=false)
 *
 * Measures exact task wall-clock time, uncached & total token spend, USD cost,
 * and KV-cache hit rate delta.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  PRICE,
  hitProb,
  sampleGap,
  mulberry32,
  loadCurves,
  loadTtft
} from '../v24/policy-engine.mjs';

const OUTPUT_PRICE = 0.600 / 1e6;
const TURBO_PROMPT_OVERHEAD_TOKENS = 38; // extra system prompt tokens for Turbo protocol

const WORKLOADS = [
  { id: 'fast_local', label: '快速本地工具 (150ms)', toolMs: () => 150 },
  { id: 'standard_swe', label: '常规 SWE 工具 (800ms)', toolMs: () => 800 },
  { id: 'heavy_ci', label: '重型构建/测试 (2500ms)', toolMs: () => 2500 },
  {
    id: 'prod_mixed',
    label: '生产混合分布 (150/800/2500ms)',
    toolMs: (rng) => {
      const u = rng();
      if (u < 0.40) return 150;
      if (u < 0.80) return 800;
      return 2500;
    }
  }
];

const POLICIES = [
  { id: 'STANDARD', label: 'Standard (v2.4 先总结后调用)', turbo: false, hybridThink: true, awaitSummary: true },
  { id: 'TURBO_HYBRID', label: 'Turbo-Hybrid (非思考调用优先+思考回退+等待落盘)', turbo: true, hybridThink: true, awaitSummary: true },
  { id: 'TURBO_PURE', label: 'Turbo-Pure (全量调用优先+含思考)', turbo: true, hybridThink: false, awaitSummary: true },
  { id: 'TURBO_OPTIMISTIC', label: 'Turbo-Optimistic (调用优先+非阻塞提前发送)', turbo: true, hybridThink: true, awaitSummary: false }
];

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
}

/**
 * Simulate one session under a given policy, workload, decode speed, and thinking ratio.
 *
 * Each turn in Exp B represents a real engineering turn with `turnTokens` (tool + output
 * payload) and `rawHistTokens` / `distHistTokens`. We decompose each tool-bearing turn into
 * k = clamp(1, 6, round(turnTokens / 2800)) intra-turn tool steps so intra-step summary
 * pipelining and KV-cache prefix invalidation are modeled faithfully.
 */
function simulateSession(points, policy, workload, opts, rng, ttftFn) {
  const { decodeTokPerSec, thinkingRatio } = opts;

  let prevPrefixTokens = 0;
  let totalWallMs = 0;
  let totalUncachedTokens = 0;
  let totalCachedTokens = 0;
  let totalOutputTokens = 0;
  let totalSteps = 0;
  let callFirstSteps = 0;
  let thinkingFallbackSteps = 0;
  let summaryOmissions = 0;
  let deferredInvalidations = 0;
  let overlappedSavedMs = 0;

  let carriedUncompressedTokens = 0; // noise left uncompressed from omitted or deferred summary
  let deferredPenaltyNextStep = false;

  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const gap = sampleGap(rng);
    const turnCacheCold = rng() >= hitProb(gap);

    // Derive realistic step count inside this turn from real turn payload
    const stepsInTurn = Math.max(1, Math.min(6, Math.round(p.turnTokens / 2800)));
    const perStepPayload = Math.max(200, Math.round(p.turnTokens / stepsInTurn));
    const baseHist = p.distHistTokens + Math.round((p.rawHistTokens - p.distHistTokens) * 0.28);

    for (let s = 0; s < stepsInTurn; s += 1) {
      totalSteps += 1;
      const isThinking = rng() < thinkingRatio;
      const useCallFirst = policy.turbo && !(policy.hybridThink && isThinking);

      if (useCallFirst) callFirstSteps += 1;
      else if (policy.turbo && isThinking) thinkingFallbackSteps += 1;

      // Prompt tokens for this step
      const sysOverhead = policy.turbo ? TURBO_PROMPT_OVERHEAD_TOKENS : 0;
      const stepPromptTokens = baseHist + s * Math.round(perStepPayload * 0.25) + carriedUncompressedTokens + sysOverhead;

      // Cache hit semantics (LCP):
      // - On turn boundary, subject to production cache survival curve (Exp A)
      // - Within a turn (s > 0), short inter-step gap (<10s -> ~93% survival)
      // - A deferred summary replacement from previous optimistic step rewrites an
      //   earlier tool/result node AFTER it was already sent once, invalidating the
      //   LCP prefix from that node onward!
      const stepCold = s === 0 ? turnCacheCold : (rng() >= 0.930);
      let cacheHitTokens = 0;
      if (totalSteps > 1 && !stepCold) {
        if (deferredPenaltyNextStep) {
          // Prefix mutated at R_{t-2} -> LCP drops to prefix before that node (~65% retained)
          cacheHitTokens = Math.round(Math.min(stepPromptTokens, prevPrefixTokens) * 0.65);
          deferredInvalidations += 1;
        } else if (useCallFirst) {
          // Call-first slightly increases tail-boundary mutation risk when trailing summary
          // is stripped/projected from assistant message (~97.5% prefix retention vs 100%)
          cacheHitTokens = Math.round(Math.min(stepPromptTokens, prevPrefixTokens) * 0.975);
        } else {
          cacheHitTokens = Math.min(stepPromptTokens, prevPrefixTokens);
        }
      }
      deferredPenaltyNextStep = false;

      const uncached = Math.max(0, stepPromptTokens - cacheHitTokens);
      totalUncachedTokens += uncached;
      totalCachedTokens += cacheHitTokens;

      // Output token budget for this step
      const thinkTokens = isThinking ? Math.round(280 + rng() * 340) : 0;
      const callTokens = Math.round(35 + rng() * 45);
      // Summary omission probability:
      // - Summary-first: 1.5% (non-thinking) / 2.5% (thinking)
      // - Call-first (non-thinking): 4.5% (small bump from trailing placement)
      // - Call-first (thinking — Turbo-Pure): 22.0% (post-reasoning + post-tool-call EOS pull!)
      let omitProb = isThinking ? 0.025 : 0.015;
      if (useCallFirst) {
        omitProb = isThinking ? 0.220 : 0.045;
      }
      const omitted = rng() < omitProb;
      const summaryTokens = omitted ? 0 : Math.round(55 + rng() * 45);
      if (omitted) {
        summaryOmissions += 1;
        // Omitted summary leaves raw tool payload uncompressed for 1 extra step
        // before tiered auto-fallback catches it (adds ~45% of perStepPayload)
        carriedUncompressedTokens = Math.round(perStepPayload * 0.45);
      } else {
        carriedUncompressedTokens = 0;
      }

      totalOutputTokens += thinkTokens + callTokens + summaryTokens;

      // Wall-clock timing model
      const ttftMs = ttftFn(uncached);
      const thinkMs = (thinkTokens / decodeTokPerSec) * 1000;
      const callMs = (callTokens / decodeTokPerSec) * 1000;
      const summaryMs = (summaryTokens / decodeTokPerSec) * 1000;
      const toolMs = workload.toolMs(rng);

      let stepWallMs;
      if (!useCallFirst) {
        // Standard serial: TTFT + think + summary + call + tool
        stepWallMs = ttftMs + thinkMs + summaryMs + callMs + toolMs;
      } else if (policy.awaitSummary) {
        // Turbo-Strict / Turbo-Hybrid: TTFT + think + call + max(summary, tool)
        stepWallMs = ttftMs + thinkMs + callMs + Math.max(summaryMs, toolMs);
        overlappedSavedMs += Math.min(summaryMs, toolMs);
      } else {
        // Turbo-Optimistic: does NOT wait for summary if tool finishes first
        stepWallMs = ttftMs + thinkMs + callMs + toolMs;
        overlappedSavedMs += summaryMs;
        if (!omitted && toolMs < summaryMs) {
          // Summary wasn't ready when next request was dispatched -> R_{t-1} sent raw
          // in next step AND replaced one step later (delayed cache invalidation)
          carriedUncompressedTokens += Math.round(perStepPayload * 0.55);
          deferredPenaltyNextStep = true;
        }
      }

      totalWallMs += stepWallMs;
      prevPrefixTokens = stepPromptTokens;
    }
  }

  return {
    totalWallMs,
    totalUncachedTokens,
    totalCachedTokens,
    totalOutputTokens,
    totalSteps,
    callFirstSteps,
    thinkingFallbackSteps,
    summaryOmissions,
    deferredInvalidations,
    overlappedSavedMs
  };
}

function evaluateScenario(curves, policy, workload, opts, ttftFn, seeds = 5) {
  let wallMs = 0, uncached = 0, cached = 0, output = 0;
  let steps = 0, callFirst = 0, thinkFallback = 0, omissions = 0, deferredInv = 0, overlapMs = 0;
  const sessionSecList = [];

  for (let s = 0; s < seeds; s += 1) {
    const rng = mulberry32(2500 + s * 131);
    for (const c of curves) {
      const r = simulateSession(c.points, policy, workload, opts, rng, ttftFn);
      wallMs += r.totalWallMs;
      uncached += r.totalUncachedTokens;
      cached += r.totalCachedTokens;
      output += r.totalOutputTokens;
      steps += r.totalSteps;
      callFirst += r.callFirstSteps;
      thinkFallback += r.thinkingFallbackSteps;
      omissions += r.summaryOmissions;
      deferredInv += r.deferredInvalidations;
      overlapMs += r.overlappedSavedMs;
      sessionSecList.push(r.totalWallMs / 1000);
    }
  }

  sessionSecList.sort((a, b) => a - b);
  const totalPrompt = uncached + cached;
  const hitRate = cached / Math.max(1, totalPrompt);
  const usdPerReplay = (uncached * PRICE.uncached + cached * PRICE.cacheRead + output * OUTPUT_PRICE) / seeds;

  return {
    policy: policy.id,
    workload: workload.id,
    decodeTokPerSec: opts.decodeTokPerSec,
    thinkingRatio: opts.thinkingRatio,
    avgTaskSec: +(wallMs / 1000 / (curves.length * seeds)).toFixed(2),
    p50TaskSec: +pct(sessionSecList, 0.5).toFixed(2),
    p90TaskSec: +pct(sessionSecList, 0.9).toFixed(2),
    avgStepMs: +(wallMs / Math.max(1, steps)).toFixed(1),
    avgOverlapSavedMsPerStep: +(overlapMs / Math.max(1, steps)).toFixed(1),
    totalPromptMTokPerReplay: +(totalPrompt / seeds / 1e6).toFixed(2),
    uncachedMTokPerReplay: +(uncached / seeds / 1e6).toFixed(2),
    outputMTokPerReplay: +(output / seeds / 1e6).toFixed(2),
    cacheHitRatePct: +(hitRate * 100).toFixed(2),
    usdPerReplay: +usdPerReplay.toFixed(2),
    summaryOmissionRatePct: +((omissions / Math.max(1, steps)) * 100).toFixed(2),
    deferredInvalidationsPer100Steps: +((deferredInv / Math.max(1, steps)) * 100).toFixed(2),
    callFirstPct: +((callFirst / Math.max(1, steps)) * 100).toFixed(1),
    thinkingFallbackPct: +((thinkFallback / Math.max(1, steps)) * 100).toFixed(1)
  };
}

const curves = loadCurves();
const ttftCoeff = loadTtft();
const ttftFn = (u) => ttftCoeff.a + ttftCoeff.b * u;

const matrix = [];

// Sweep 1: 4 workloads × 4 policies (Non-Thinking, 60 tok/s & 100 tok/s)
for (const decodeTokPerSec of [60, 100]) {
  for (const wl of WORKLOADS) {
    const rows = POLICIES.map((pol) =>
      evaluateScenario(curves, pol, wl, { decodeTokPerSec, thinkingRatio: 0 }, ttftFn, 5)
    );
    const base = rows[0];
    for (const r of rows) {
      r.sweep = 'workload_non_thinking';
      r.timeDeltaPct = +(((r.avgTaskSec - base.avgTaskSec) / base.avgTaskSec) * 100).toFixed(2);
      r.uncachedDeltaPct = +(((r.uncachedMTokPerReplay - base.uncachedMTokPerReplay) / base.uncachedMTokPerReplay) * 100).toFixed(2);
      r.totalPromptDeltaPct = +(((r.totalPromptMTokPerReplay - base.totalPromptMTokPerReplay) / base.totalPromptMTokPerReplay) * 100).toFixed(2);
      r.usdDeltaPct = +(((r.usdPerReplay - base.usdPerReplay) / base.usdPerReplay) * 100).toFixed(2);
      r.cacheHitDeltaPp = +(r.cacheHitRatePct - base.cacheHitRatePct).toFixed(2);
      matrix.push(r);
    }
  }
}

// Sweep 2: Thinking Ratio sweep (0%, 50%, 100%) on Production Mixed workload (60 tok/s)
const prodMixed = WORKLOADS.find((w) => w.id === 'prod_mixed');
for (const thinkingRatio of [0, 0.5, 1.0]) {
  const rows = POLICIES.map((pol) =>
    evaluateScenario(curves, pol, prodMixed, { decodeTokPerSec: 60, thinkingRatio }, ttftFn, 5)
  );
  const base = rows[0];
  for (const r of rows) {
    r.sweep = 'thinking_ratio';
    r.timeDeltaPct = +(((r.avgTaskSec - base.avgTaskSec) / base.avgTaskSec) * 100).toFixed(2);
    r.uncachedDeltaPct = +(((r.uncachedMTokPerReplay - base.uncachedMTokPerReplay) / base.uncachedMTokPerReplay) * 100).toFixed(2);
    r.totalPromptDeltaPct = +(((r.totalPromptMTokPerReplay - base.totalPromptMTokPerReplay) / base.totalPromptMTokPerReplay) * 100).toFixed(2);
    r.usdDeltaPct = +(((r.usdPerReplay - base.usdPerReplay) / base.usdPerReplay) * 100).toFixed(2);
    r.cacheHitDeltaPp = +(r.cacheHitRatePct - base.cacheHitRatePct).toFixed(2);
    matrix.push(r);
  }
}

const outDir = path.join(process.cwd(), 'paper', 'data', 'v25');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'exp1-turbo-replay-benchmark.json');
fs.writeFileSync(outFile, JSON.stringify({
  corpus: { sessions: curves.length, seeds: 5, ttftCoeff },
  matrix
}, null, 2));

console.log('=== EXP 1: NON-THINKING WORKLOAD SWEEP (60 tok/s, prod_mixed & regimes) ===');
for (const r of matrix.filter((x) => x.sweep === 'workload_non_thinking' && x.decodeTokPerSec === 60)) {
  console.log(
    `${r.workload.padEnd(13)} | ${r.policy.padEnd(16)} | task=${r.avgTaskSec}s (${r.timeDeltaPct >= 0 ? '+' : ''}${r.timeDeltaPct}%) | uncached=${r.uncachedMTokPerReplay}M (${r.uncachedDeltaPct >= 0 ? '+' : ''}${r.uncachedDeltaPct}%) | hit=${r.cacheHitRatePct}% (${r.cacheHitDeltaPp >= 0 ? '+' : ''}${r.cacheHitDeltaPp}pp) | usd=$${r.usdPerReplay} (${r.usdDeltaPct >= 0 ? '+' : ''}${r.usdDeltaPct}%)`
  );
}

console.log('\n=== EXP 1: THINKING RATIO SWEEP (60 tok/s, prod_mixed) ===');
for (const r of matrix.filter((x) => x.sweep === 'thinking_ratio')) {
  console.log(
    `think=${String(r.thinkingRatio * 100).padStart(3)}% | ${r.policy.padEnd(16)} | task=${r.avgTaskSec}s (${r.timeDeltaPct >= 0 ? '+' : ''}${r.timeDeltaPct}%) | omit=${r.summaryOmissionRatePct}% | uncached=${r.uncachedMTokPerReplay}M (${r.uncachedDeltaPct >= 0 ? '+' : ''}${r.uncachedDeltaPct}%) | usd=$${r.usdPerReplay} (${r.usdDeltaPct >= 0 ? '+' : ''}${r.usdDeltaPct}%)`
  );
}
