#!/usr/bin/env node
/**
 * OSWYN v2.5 Experiment 3 (v2): LIVE multi-turn gateway calibration probe.
 *
 * WHY v2: the original probe measured a single non-streaming turn with
 * `thinking: {type:'enabled'}`. Two measured facts invalidated that design —
 *   1. the magpie gateway IGNORES `thinking` and only honours `reasoning_effort`,
 *      so both "thinking" arms silently measured non-thinking behaviour;
 *   2. Turbo's win is not the total response time but WHEN the next tool call
 *      becomes dispatchable, which is only observable on the stream.
 * v2 therefore streams every turn and timestamps: first delta, end of reasoning,
 * completion of the [NEXT_CALL: ...] token run, completion of the result-summary
 * fence, and end of stream. Those four timestamps are what exp1's constants
 * (decode rate, summaryMs, callMs, overlap) were previously ASSUMED to be.
 *
 * Usage:
 *   OSWYN_MODEL=workbuddy/deepseek-v4.1-flash node paper/scripts/v25/exp3-live-gateway-turbo-eval.mjs
 * Env: OSWYN_GATEWAY · OSWYN_MODEL · OSWYN_TURBO_TURNS · OSWYN_TURBO_SEEDS ·
 *      OSWYN_ARMS · OSWYN_PACE_MS · OSWYN_RETRIES · OSWYN_WAIT_FOR_RESET ·
 *      OSWYN_OUT · OSWYN_RAW · OSWYN_TAG
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { protocolText } from '../../../lib/prompts/index.js';
import { findSummaryBlock } from '../../../lib/core/parse.js';

const BASE = process.env.OSWYN_GATEWAY || 'http://127.0.0.1:3425/v1';
const MODEL = process.env.OSWYN_MODEL || 'workbuddy/deepseek-v4.1-flash';
const TURNS = Number(process.env.OSWYN_TURBO_TURNS || process.env.OSWYN_TURBO_RUNS || 8);
const SEEDS = Number(process.env.OSWYN_TURBO_SEEDS || 1);
const PACE_MS = Number(process.env.OSWYN_PACE_MS || 700);
const MAX_RETRY = Number(process.env.OSWYN_RETRIES || 6);
const WAIT_FOR_RESET = process.env.OSWYN_WAIT_FOR_RESET === '1';
const TAG = process.env.OSWYN_TAG || 'default';
const OUT = process.env.OSWYN_OUT || path.join('paper', 'data', 'v25', `exp3-live-${TAG}.json`);
const RAW_DIR = process.env.OSWYN_RAW || path.join('paper', 'data', 'v25', `exp3-raw-${TAG}`);
const ONLY = (process.env.OSWYN_ARMS || '').split(',').map((s) => s.trim()).filter(Boolean);

const ARMS = [
  { id: 'STANDARD_NON_THINK', turbo: false, think: false, effort: 'off', maxTokens: 1000, label: '先总结后调用 · 非思考' },
  { id: 'TURBO_NON_THINK', turbo: true, think: false, effort: 'off', maxTokens: 1000, label: '先调用后总结 · 非思考' },
  // Thinking arms need a much larger budget: reasoning alone consumed the full 700-token
  // window in the first pilot, which truncates the call/summary and FAKES a compliance
  // failure. 4000 keeps reasoning + call + summary inside the window.
  { id: 'STANDARD_THINK', turbo: false, think: true, effort: 'high', maxTokens: 4000, label: '先总结后调用 · 思考' },
  { id: 'TURBO_PURE_THINK', turbo: true, think: true, effort: 'high', maxTokens: 4000, label: '先调用后总结 · 思考' },
].filter((a) => !ONLY.length || ONLY.includes(a.id));

function toolLog(turn) {
  const base = 1000 + turn * 45;
  const body = Array.from({ length: 45 }, (_, i) =>
    `[2026-12-03T10:${String(i % 60).padStart(2, '0')}:00Z] worker-${i % 4} INFO processed batch=${base + i} latency_ms=${18 + (i % 7)} status=OK`
  ).join('\n');
  return body + `\nSUMMARY_METRIC: TOTAL_BATCHES=45, ERROR_COUNT=${(turn * 7) % 3}, P99_MS=${20 + (turn % 5)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resetInstant(message) {
  const m = /reset at (\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})\s*UTC\+8/.exec(message || '');
  if (!m) return null;
  return Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}+08:00`);
}

async function postStream(body, meta) {
  const payload = JSON.stringify(body);
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const t0 = performance.now();
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: payload
    });
    if (!res.ok) {
      let text = '';
      try { text = await res.text(); } catch { /* ignore */ }
      let message = text;
      try { message = JSON.parse(text).error.message; } catch { /* keep raw */ }
      const resetAt = resetInstant(message);
      const status = res.status;
      if (attempt <= MAX_RETRY && (status === 429 || status >= 500)) {
        let waitMs = Math.min(60_000, 1500 * 2 ** (attempt - 1));
        if (status === 429 && resetAt) {
          const delta = resetAt - Date.now();
          if (delta > 0 && delta < 3 * 3600_000 && WAIT_FOR_RESET) waitMs = delta + 2000;
        }
        process.stderr.write(`[retry ${attempt}/${MAX_RETRY}] ${status} ${meta.arm}#${meta.turn} wait ${Math.round(waitMs / 1000)}s :: ${String(message).slice(0, 160)}\n`);
        await sleep(waitMs);
        continue;
      }
      return { ok: false, status, error: message, attempts: attempt };
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    let content = '';
    let reasoning = '';
    let usage = null;
    let finish = null;
    const ts = { first: 0, reasonEnd: 0, callDone: 0, summaryStart: 0, summaryDone: 0, end: 0 };
    let sawReasoning = false;
    const mark = (k) => { if (!ts[k]) ts[k] = performance.now() - t0; };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = sseBuf.indexOf('\n')) >= 0) {
        const line = sseBuf.slice(0, idx).trim();
        sseBuf = sseBuf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk.usage) usage = chunk.usage;
        const choice = (chunk.choices || [])[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const d = choice.delta || {};
        if (d.reasoning_content) { sawReasoning = true; mark('first'); reasoning += d.reasoning_content; }
        if (d.content) {
          mark('first');
          if (sawReasoning && !ts.reasonEnd) mark('reasonEnd');
          content += d.content;
          if (!ts.callDone && /\[NEXT_CALL:[^\]]*\]/.test(content)) mark('callDone');
          if (!ts.summaryStart) {
            const s = content.indexOf('```result-summary');
            if (s >= 0) ts.summaryStart = performance.now() - t0;
          }
          if (!ts.summaryDone && ts.summaryStart) {
            const s = content.indexOf('```result-summary');
            if (content.indexOf('```', s + 3) >= 0) ts.summaryDone = performance.now() - t0;
          }
        }
      }
    }
    mark('end');
    if (!ts.reasonEnd) ts.reasonEnd = ts.first;

    const summary = findSummaryBlock(content);
    const callMatch = /\[NEXT_CALL:\s*([^\]]*)\]/.exec(content);
    const summaryIdx = content.indexOf('```result-summary');
    const callIdx = callMatch ? content.indexOf(callMatch[0]) : -1;
    const u = usage || {};
    const rec = {
      arm: meta.arm, seed: meta.seed, turn: meta.turn, attempts: attempt,
      ttftMs: Math.round(ts.first), reasonEndMs: Math.round(ts.reasonEnd),
      callDoneMs: Math.round(ts.callDone), summaryStartMs: Math.round(ts.summaryStart),
      summaryDoneMs: Math.round(ts.summaryDone), endMs: Math.round(ts.end),
      hasCall: Boolean(callMatch), callText: callMatch ? callMatch[1].trim() : null,
      hasSummary: Boolean(summary), summaryChars: summary ? summary.body.length : 0,
      // Protocol adherence: the normalised directive forbids the dual-track reply memo
      // on intermediate steps. Any leak shows up here instead of silently inflating
      // completion tokens for one arm only.
      hasReplySummary: /```reply-summary/.test(content),
      order: callIdx >= 0 && summaryIdx >= 0 ? (callIdx < summaryIdx ? 'call-first' : 'summary-first') : (callIdx >= 0 ? 'call-only' : 'summary-only'),
      promptTokens: u.prompt_tokens ?? null,
      cachedTokens: (u.prompt_tokens_details || {}).cached_tokens ?? null,
      cacheWriteTokens: (u.prompt_tokens_details || {}).cache_write_tokens ?? null,
      completionTokens: u.completion_tokens ?? null,
      reasoningTokens: (u.completion_tokens_details || {}).reasoning_tokens ?? null,
      promptChars: body.messages.reduce((n, m) => n + m.content.length, 0),
      finish,
      truncated: finish === 'length',
      content,
      reasoning
    };
    fs.mkdirSync(RAW_DIR, { recursive: true });
    fs.writeFileSync(path.join(RAW_DIR, `${meta.arm}-s${meta.seed}-t${meta.turn}.json`), JSON.stringify(rec, null, 2));
    return { ok: true, rec };
  }
}

function median(xs) {
  const a = [...xs].filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

function armPrompt(arm) {
  return protocolText('native', {
    turboOrdering: arm.turbo ? 'call-first' : 'summary-first',
    turboKeepSummaryFirstWhenThinking: false
  });
}

// One conversational turn for one arm. Split out of runArm so the harness can either run
// an arm start-to-finish (arm-major) or interleave both orderings turn by turn.
async function stepTurn(ctx, t) {
  const { arm, seed, messages, rows } = ctx;
  {
    const log = toolLog(t);
    const directive = arm.turbo
      ? `Step ${t}: emit your next tool action FIRST as [NEXT_CALL: check_metrics(batch=${1044 + t})] and only then append a \`\`\`result-summary fence compressing the tool log above.`
      : `Step ${t}: compress the tool log above in a \`\`\`result-summary fence FIRST, then emit your next tool action as [NEXT_CALL: check_metrics(batch=${1044 + t})].`;
    // Both arms must produce the SAME two artefacts. Otherwise the arm whose output
    // happens to be shorter wins for a reason unrelated to ordering: in the first
    // pilot the STANDARD arm appended a ~700-char reply-summary that TURBO never
    // emitted, halving its token count for free.
    const intermediateRule = '\n\nIntermediate step rules: do NOT emit a ```reply-summary fence. Do not add any prose after the [NEXT_CALL: ...] marker. Emit exactly the result-summary fence and the next-call marker, nothing else. Keep the result-summary under 80 tokens (6 short bullet lines max).';
    messages.push({ role: 'user', content: `${directive}${intermediateRule}\n\n[Tool Result · bash · seq=${t + 3}]\n${log}` });
    const out = await postStream({
      model: MODEL, stream: true, stream_options: { include_usage: true },
      temperature: 0, max_tokens: arm.maxTokens || 1000,
      ...(arm.think ? { reasoning_effort: arm.effort } : { reasoning_effort: 'off' }),
      messages
    }, { arm: arm.id, seed, turn: t });
    if (!out.ok) {
      rows.push({ arm: arm.id, seed, turn: t, error: out.error, status: out.status });
      return;
    }
    const rec = out.rec;
    const projection = findSummaryBlock(rec.content);
    const surfaced = projection
      ? rec.content.slice(0, projection.start) + rec.content.slice(projection.end)
      : rec.content;
    messages.push({ role: 'assistant', content: surfaced.trim() });
    if (projection) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      lastUser.content = `[Tool Result · bash · seq=${t + 3} · distilled]\n${projection.body.trim()}`;
    }
    delete rec.content;
    delete rec.reasoning;
    rows.push(rec);
    if (PACE_MS) await sleep(PACE_MS);
  }
}

async function runArm(arm, seed) {
  const sysPrompt = armPrompt(arm);
  const ctx = { arm, seed, messages: [{ role: 'system', content: sysPrompt }], rows: [], sysChars: sysPrompt.length };
  for (let t = 1; t <= TURNS; t += 1) await stepTurn(ctx, t);
  return { arm, seed, rows: ctx.rows, sysChars: ctx.sysChars };
}

function summarize(armRuns) {
  const all = armRuns.flatMap((r) => r.rows).filter((r) => !r.error);
  // A turn that hit the max_token ceiling says nothing about compliance: the call or
  // the summary may simply not fit. Score compliance on naturally-stopped turns only
  // and report truncations separately, or a budget bug looks like model forgetting.
  const ok = all.filter((r) => !r.truncated);
  const truncated = all.filter((r) => r.truncated);
  const decode = ok.map((r) => {
    const span = (r.endMs - (r.reasonEndMs || r.ttftMs)) / 1000;
    return span > 0 && r.completionTokens ? r.completionTokens / span : null;
  });
  const summaryMs = ok.filter((r) => r.summaryStartMs && r.summaryDoneMs).map((r) => r.summaryDoneMs - r.summaryStartMs);
  const callMs = ok.map((r) => {
    const start = r.reasonEndMs || r.ttftMs;
    return r.callDoneMs ? r.callDoneMs - start : null;
  });
  const tailMs = ok.filter((r) => r.callDoneMs).map((r) => r.endMs - r.callDoneMs);
  const hitRate = ok.filter((r) => r.promptTokens).map((r) => (r.cachedTokens || 0) / r.promptTokens);
  const out = {
    turns: ok.length,
    truncatedTurns: truncated.length,
    errors: armRuns.length ? armRuns.flatMap((r) => r.rows).filter((r) => r.error).length : 0,
    medianTtftMs: median(ok.map((r) => r.ttftMs)),
    medianDecodeTokPerSec: median(decode),
    medianSummaryMs: median(summaryMs),
    medianCallMs: median(callMs),
    medianTailAfterCallMs: median(tailMs),
    medianEndMs: median(ok.map((r) => r.endMs)),
    summaryCompliance: ok.length ? Number((ok.filter((r) => r.hasSummary).length / ok.length).toFixed(4)) : null,
    replySummaryRate: ok.length ? Number((ok.filter((r) => r.hasReplySummary).length / ok.length).toFixed(4)) : null,
    callCompliance: ok.length ? Number((ok.filter((r) => r.hasCall).length / ok.length).toFixed(4)) : null,
    cacheHitRatio: hitRate.length ? Number((hitRate.reduce((a, b) => a + b, 0) / hitRate.length).toFixed(4)) : null,
    meanPromptTokens: ok.length ? Math.round(ok.reduce((n, r) => n + (r.promptTokens || 0), 0) / ok.length) : null,
    meanSummaryChars: ok.length ? Math.round(ok.reduce((n, r) => n + (r.summaryChars || 0), 0) / ok.length) : null,
    orderCounts: ok.reduce((acc, r) => { acc[r.order] = (acc[r.order] || 0) + 1; return acc; }, {}),
    thinkTokenMedian: median(ok.map((r) => r.reasoningTokens || 0))
  };
  return out;
}

function buildPayload(results, startedAt) {
  return {
    schema: 'oswyn-v25-exp3-live/v2',
    tag: TAG,
    model: MODEL,
    gateway: BASE,
    turns: TURNS,
    seeds: SEEDS,
    startedAt,
    finishedAt: new Date().toISOString(),
    arms: results.map((r) => ({ id: r.arm.id, label: r.arm.label, turbo: r.arm.turbo, think: r.arm.think, effort: r.arm.effort, systemPromptChars: r.sysChars, stats: r.stats, rows: r.rows }))
  };
}

function flush(payload) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
}

// Arm-major order confounds the comparison with provider drift: each arm is measured in
// its own time window, so a load change over the run looks like an ordering effect. In
// interleaved mode the arms take their turn t back to back and the lead arm alternates, so
// drift and warm-up hit every arm alike.
const INTERLEAVE = process.env.OSWYN_INTERLEAVE === '1';

async function main() {
  const startedAt = new Date().toISOString();
  const results = [];
  if (INTERLEAVE) {
    for (let s = 0; s < SEEDS; s += 1) {
      const contexts = ARMS.map((arm) => {
        const sysPrompt = armPrompt(arm);
        return { arm, seed: s, messages: [{ role: 'system', content: sysPrompt }], rows: [], sysChars: sysPrompt.length };
      });
      for (let t = 1; t <= TURNS; t += 1) {
        const order = t % 2 === 1 ? contexts : [...contexts].reverse();
        for (const ctx of order) {
          process.stderr.write(`[turn] ${ctx.arm.id} seed=${s} t=${t} model=${MODEL}\n`);
          await stepTurn(ctx, t);
        }
        flush(buildPayload(contexts.map((c) => ({
          arm: c.arm, seed: s, rows: c.rows, sysChars: c.sysChars, stats: summarize([{ rows: c.rows }])
        })), startedAt));
      }
      for (const c of contexts) results.push({ arm: c.arm, seed: s, rows: c.rows, sysChars: c.sysChars, stats: summarize([{ rows: c.rows }]) });
    }
  } else {
    for (const arm of ARMS) {
      for (let s = 0; s < SEEDS; s += 1) {
        process.stderr.write(`[arm] ${arm.id} seed=${s} model=${MODEL} turns=${TURNS}\n`);
        const run = await runArm(arm, s);
        results.push({ ...run, stats: summarize([run]) });
        // Persist after every arm: the primary model's allowance can be cut off
        // mid-run, and re-collecting an 8-turn trace costs another quota window.
        flush(buildPayload(results, startedAt));
      }
    }
  }
  const payload = buildPayload(results, startedAt);
  flush(payload);
  for (const a of payload.arms) {
    process.stderr.write(`${a.id.padEnd(20)} ttft=${a.stats.medianTtftMs}ms decode=${a.stats.medianDecodeTokPerSec}tok/s summary=${a.stats.medianSummaryMs}ms call=${a.stats.medianCallMs}ms tail=${a.stats.medianTailAfterCallMs}ms cache=${a.stats.cacheHitRatio} sumOK=${a.stats.summaryCompliance}\n`);
  }
  process.stderr.write(`wrote ${OUT}\n`);
}

main().catch((e) => { process.stderr.write(`FATAL ${e && e.stack ? e.stack : e}\n`); process.exit(1); });
