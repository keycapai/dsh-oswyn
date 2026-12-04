#!/usr/bin/env node
/**
 * OSWYN v2.5 Experiment 3: Live Gateway Compliance & Latency Probe (Standalone).
 *
 * Run locally against your DeepSeek Harness gateway (default: http://127.0.0.1:3425/v1):
 *   node paper/scripts/v25/exp3-live-gateway-turbo-eval.mjs
 *
 * Tests 4 live arms across a multi-step tool workflow:
 *   1. STANDARD_NON_THINK  (Summary-First, Non-Thinking)
 *   2. TURBO_NON_THINK     (Call-First -> Summary-After, Non-Thinking)
 *   3. STANDARD_THINK      (Summary-First, Thinking enabled)
 *   4. TURBO_PURE_THINK    (Call-First -> Summary-After, Thinking enabled)
 *
 * Measures live wall-clock latency, summary compliance rate (forgetting rate),
 * prompt_tokens, cached_tokens, and completion_tokens.
 */
import fs from 'node:fs';
import path from 'node:path';
import { protocolText } from '../../../lib/prompts/index.js';
import { findSummaryBlock } from '../../../lib/core/parse.js';

const BASE = process.env.OSWYN_GATEWAY || 'http://127.0.0.1:3425/v1';
const MODEL = process.env.OSWYN_MODEL || 'group/deepseek-v4.1-flash';
const RUNS = Number(process.env.OSWYN_TURBO_RUNS || 3);

const SAMPLE_TOOL_LOG = Array.from({ length: 45 }, (_, i) =>
  `[2026-12-03T10:00:${String(i).padStart(2, '0')}Z] worker-${i % 4} INFO processed batch=${1000 + i} latency_ms=${18 + (i % 7)} status=OK`
).join('\n') + '\nSUMMARY_METRIC: TOTAL_BATCHES=45, ERROR_COUNT=0, P99_MS=24';

async function probeArm(arm) {
  const sysPrompt = protocolText('native', {
    turboOrdering: arm.turboCallFirst ? 'call-first' : 'summary-first',
    turboKeepSummaryFirstWhenThinking: false
  });
  const rows = [];

  for (let r = 0; r < RUNS; r += 1) {
    const messages = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: `Run #${r + 1}: Inspect the previous bash log below, then emit your next tool action as [NEXT_CALL: check_metrics(batch=1044)] and compress the previous tool log using \`\`\`result-summary.` },
      { role: 'user', content: `[Tool Result · bash · seq=4]\n${SAMPLE_TOOL_LOG}` }
    ];
    const t0 = Date.now();
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages,
        max_tokens: 450,
        temperature: 0,
        ...(arm.thinking ? { thinking: { type: 'enabled' } } : {})
      })
    });
    const body = await res.json();
    const ms = Date.now() - t0;
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
    const text = body.choices?.[0]?.message?.content || '';
    const block = findSummaryBlock(text);
    const callIdx = text.indexOf('[NEXT_CALL:');
    const sumIdx = text.indexOf('```result-summary');
    const orderCorrect = arm.turboCallFirst
      ? (callIdx >= 0 && sumIdx > callIdx)
      : (sumIdx >= 0 && (callIdx < 0 || sumIdx < callIdx));
    const u = body.usage || {};
    rows.push({
      arm: arm.id,
      run: r + 1,
      ms,
      hasSummary: Boolean(block),
      orderCorrect,
      promptTokens: u.prompt_tokens || 0,
      cachedTokens: u.prompt_tokens_details?.cached_tokens || 0,
      completionTokens: u.completion_tokens || 0
    });
  }
  return rows;
}

const ARMS = [
  { id: 'STANDARD_NON_THINK', turboCallFirst: false, thinking: false },
  { id: 'TURBO_NON_THINK', turboCallFirst: true, thinking: false },
  { id: 'STANDARD_THINK', turboCallFirst: false, thinking: true },
  { id: 'TURBO_PURE_THINK', turboCallFirst: true, thinking: true }
];

const allRows = [];
for (const arm of ARMS) {
  const rows = await probeArm(arm);
  allRows.push(...rows);
}

const outDir = path.join(process.cwd(), 'paper', 'data', 'v25');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(
  path.join(outDir, 'exp3-live-gateway-turbo-eval.json'),
  JSON.stringify({ base: BASE, model: MODEL, runs: RUNS, rows: allRows }, null, 2)
);
console.log('Saved live gateway probe results to paper/data/v25/exp3-live-gateway-turbo-eval.json');
