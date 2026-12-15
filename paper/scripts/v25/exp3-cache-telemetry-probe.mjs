#!/usr/bin/env node
/**
 * OSWYN v2.5 · cache-telemetry probe.
 *
 * WHY: §5 needs to know whether the measured route reports PREFIX-granular cache
 * hits or only exact-prompt repeats. The distinction decides whether the 0.975
 * prefix-retention constant can be calibrated at all on this route.
 *
 * Three shapes, each issued twice with a pause:
 *   A  identical prompt            (upper bound: cache works at all)
 *   B  shared system + new suffix  (prefix reuse)
 *   C  OSWYN-like rewritten history(distilled prior tool result + new turn)
 *
 * Usage: node paper/scripts/v25/exp3-cache-telemetry-probe.mjs
 * Writes paper/data/v25/exp3-cache-telemetry-probe.json
 */
import fs from 'node:fs';

const BASE = process.env.OSWYN_GATEWAY || 'http://127.0.0.1:3425/v1';
const MODEL = process.env.OSWYN_MODEL || 'workbuddy/deepseek-v4.1-flash';
const GAP_MS = Number(process.env.OSWYN_PACE_MS || 700);
const OUT = process.env.OSWYN_OUT || 'paper/data/v25/exp3-cache-telemetry-probe.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(messages, maxTokens = 40) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL, messages, temperature: 0, max_tokens: maxTokens,
      stream: true, stream_options: { include_usage: true },
    }),
  });
  const text = await res.text();
  let usage = null;
  let content = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    let obj;
    try { obj = JSON.parse(line.slice(6)); } catch { continue; }
    if (obj.usage) usage = obj.usage;
    const delta = obj.choices?.[0]?.delta;
    if (delta?.content) content += delta.content;
  }
  const detail = usage?.prompt_tokens_details || {};
  return {
    status: res.status,
    ms: Date.now() - t0,
    promptTokens: usage?.prompt_tokens ?? null,
    cachedTokens: detail.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? null,
    content: content.slice(0, 120),
  };
}

const SYS = '系统提示：你是 OSWYN 运行时助手，必须遵循协议。'.repeat(40);
const LOG = '[Tool Result]\n' + Array.from({ length: 45 }, (_, i) => `row ${i} latency=${18 + (i % 7)}`).join('\n');

const shapes = {
  A: { label: 'identical prompt', make: () => [{ role: 'system', content: SYS }, { role: 'user', content: LOG }] },
  B: { label: 'shared system + new suffix', make: () => [{ role: 'system', content: SYS }, { role: 'user', content: LOG + '\nstep=2' }] },
  C: { label: 'rewritten history (OSWYN-like)', make: () => [{
    role: 'system', content: SYS },
    { role: 'user', content: '[distilled] 45 batches OK' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'continue' },
  ] },
};

const out = { schema: 'oswyn-v25-cache-telemetry-probe/1', model: MODEL, gateway: BASE, at: new Date().toISOString(), shapes: {} };
for (const [key, shape] of Object.entries(shapes)) {
  const msgs = shape.make();
  const first = await call(msgs);
  await sleep(GAP_MS);
  const repeat = await call(msgs);
  out.shapes[key] = { label: shape.label, first, repeat };
  process.stderr.write(`[${key}] ${shape.label}: first cached=${first.cachedTokens}/${first.promptTokens} repeat cached=${repeat.cachedTokens}/${repeat.promptTokens}\n`);
}
const r = out.shapes;
out.verdict = {
  exactRepeatCached: r.A.repeat.cachedTokens > 0,
  prefixReuseCached: r.B.repeat.cachedTokens > 0,
  rewrittenHistoryCached: r.C.repeat.cachedTokens > 0,
};
out.verdict.prefixGranular = out.verdict.prefixReuseCached || out.verdict.rewrittenHistoryCached;
fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
process.stderr.write(`verdict: ${JSON.stringify(out.verdict)}\nwrote ${OUT}\n`);