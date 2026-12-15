#!/usr/bin/env node
/**
 * OSWYN v2.5 Experiment 2: Real-Runtime TurboStreamCoordinator Wall-Clock Harness.
 *
 * Executes the actual production `TurboStreamCoordinator` + `applyFromAssistantMessage`
 * code path on a 12-step agent workflow using real async timers (10x accelerated scale
 * so 12 steps complete in ~2 seconds while preserving exact concurrency/overlap ratios).
 *
 * Verifies:
 *   1. Real wall-clock speedup (Standard vs Turbo-Strict vs Turbo-Optimistic)
 *   2. 100% target isolation (0 mis-targeted replacements of newly dispatched R_t)
 *   3. Exact deferred-apply counts when tool finishes before trailing summary
 */
import fs from 'node:fs';
import path from 'node:path';
import { TurboStreamCoordinator } from '../../../lib/core/turbo.js';
import { applyFromAssistantMessage } from '../../../lib/presets/standard.js';

const SCALE = 0.05; // 1000ms simulated = 50ms real wall-clock (preserves exact ratio)

// Live-calibration knobs (exp3). The step table below was designed around 800-1200 ms of
// summary streaming and 300-450 ms call markers. exp3 measured ~0.36 s and ~0.02 s on
// workbuddy/deepseek-v4.1-flash, so §4 can be re-run at real magnitudes while keeping the
// coordinator logic under test unchanged.
const SUMMARY_SCALE = Number(process.env.OSWYN_SUMMARY_SCALE || 1);
const CALL_SCALE = Number(process.env.OSWYN_CALL_SCALE || 1);
const STEPS = [
  { step: 1, toolName: 'bash', toolMs: 800, summaryMs: 1100, callMs: 400, payloadLines: 60 },
  { step: 2, toolName: 'grep', toolMs: 200, summaryMs: 900, callMs: 350, payloadLines: 45 },
  { step: 3, toolName: 'bash', toolMs: 2400, summaryMs: 1200, callMs: 450, payloadLines: 90 },
  { step: 4, toolName: 'read', toolMs: 150, summaryMs: 850, callMs: 300, payloadLines: 55 },
  { step: 5, toolName: 'bash', toolMs: 1500, summaryMs: 1000, callMs: 400, payloadLines: 80 },
  { step: 6, toolName: 'bash', toolMs: 900, summaryMs: 950, callMs: 350, payloadLines: 50 },
  { step: 7, toolName: 'grep', toolMs: 180, summaryMs: 800, callMs: 300, payloadLines: 40 },
  { step: 8, toolName: 'bash', toolMs: 2600, summaryMs: 1150, callMs: 420, payloadLines: 100 },
  { step: 9, toolName: 'bash', toolMs: 700, summaryMs: 900, callMs: 360, payloadLines: 65 },
  { step: 10, toolName: 'bash', toolMs: 1800, summaryMs: 1050, callMs: 380, payloadLines: 75 },
  { step: 11, toolName: 'read', toolMs: 160, summaryMs: 850, callMs: 310, payloadLines: 48 },
  { step: 12, toolName: 'bash', toolMs: 1100, summaryMs: 950, callMs: 370, payloadLines: 70 }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(1, Math.round(ms * SCALE))));

function makeSession() {
  const log = [{ seq: 0, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'run task' }] } }];
  const nodes = [0];
  return {
    id: 'harness-sess',
    log,
    surface: { nodes },
    snapshotEvents() { return log.slice(); },
    eventAt(seq) { return log.find((e) => e.seq === seq) || null; },
    append(type, data, opts = {}) {
      const seq = log.length;
      const ev = { seq, type, data, ...opts };
      log.push(ev);
      if (opts?.surfaceOp?.op === 'replace') {
        const idx = nodes.indexOf(opts.surfaceOp.startSeq);
        if (idx >= 0) nodes[idx] = seq;
      } else if (['user/message', 'assistant/message', 'tool/result'].includes(type)) {
        nodes.push(seq);
      }
      return ev;
    }
  };
}

function makeToolResultText(step, lines) {
  return Array.from({ length: lines }, (_, i) => `step_${step}_line_${i}: diagnostic output payload data 0123456789`).join('\n');
}

async function runMode(mode) {
  const session = makeSession();
  const coord = new TurboStreamCoordinator({ awaitSummaryBeforeNextSend: mode !== 'TURBO_OPTIMISTIC' });
  let misTargeted = 0;
  let correctlyCompressed = 0;

  // Seed step 0 tool result so step 1 has a previous result to compress
  session.append('tool/result', {
    message: { role: 'tool', source: { toolName: 'bash', callId: 'call_0' }, content: [{ type: 'text', text: makeToolResultText(0, 60) }] }
  });

  const t0 = performance.now();

  for (const st of STEPS) {
    const prevCallId = `call_${st.step - 1}`;
    const currCallId = `call_${st.step}`;
    const assistantMsg = {
      role: 'assistant',
      content: [
        { type: 'tool-call', callId: currCallId, name: st.toolName, arguments: `{"step":${st.step}}` },
        { type: 'text', text: `\`\`\`result-summary\nreplace\n- step ${st.step - 1} summary ok\n\`\`\`` }
      ]
    };

    if (mode === 'STANDARD') {
      // Serial: summary streams -> call streams -> tool executes -> flush
      await sleep(st.summaryMs * SUMMARY_SCALE);
      await sleep(st.callMs * CALL_SCALE);
      const aEv = session.append('assistant/message', { message: assistantMsg });
      await sleep(st.toolMs);
      session.append('tool/result', {
        message: { role: 'tool', source: { toolName: st.toolName, callId: currCallId }, content: [{ type: 'text', text: makeToolResultText(st.step, st.payloadLines) }] }
      });
      const res = applyFromAssistantMessage(session, assistantMsg, aEv.seq, {});
      for (const a of res.applied) {
        if (a.callId === prevCallId) correctlyCompressed += 1;
        else if (a.callId === currCallId) misTargeted += 1;
      }
    } else {
      // Turbo: call streams -> IMMEDIATELY dispatch tool in parallel with summary streaming!
      await sleep(st.callMs * CALL_SCALE);
      const stepKey = `1:${st.step}`;
      const toolPromise = coord.onToolCallReady(stepKey, {
        callIds: [currCallId],
        dispatchFn: async () => {
          await sleep(st.toolMs);
          session.append('tool/result', {
            message: { role: 'tool', source: { toolName: st.toolName, callId: currCallId }, content: [{ type: 'text', text: makeToolResultText(st.step, st.payloadLines) }] }
          });
        }
      });

      const summaryPromise = sleep(st.summaryMs * SUMMARY_SCALE).then(() => {
        const aEv = session.append('assistant/message', { message: assistantMsg });
        coord.onSummaryComplete(stepKey, { seq: aEv.seq, message: assistantMsg, turn: 1, step: st.step });
      });

      await toolPromise;
      const { ready } = await coord.beforeNextSend({ awaitSummary: mode === 'TURBO_STRICT' });
      for (const item of ready) {
        const res = applyFromAssistantMessage(session, item.message, item.seq, { excludeCallIds: item.excludeCallIds });
        for (const a of res.applied) {
          if (a.callId === currCallId) misTargeted += 1;
          else correctlyCompressed += 1;
        }
      }
      if (mode === 'TURBO_STRICT') await summaryPromise;
    }
  }

  // Drain any remaining optimistic summaries at task end
  if (mode === 'TURBO_OPTIMISTIC') {
    await new Promise((r) => setTimeout(r, 80));
    const { ready } = await coord.beforeNextSend({ awaitSummary: true });
    for (const item of ready) {
      const res = applyFromAssistantMessage(session, item.message, item.seq, { excludeCallIds: item.excludeCallIds });
      correctlyCompressed += res.applied.length;
    }
  }

  const elapsedScaledMs = performance.now() - t0;
  const equivRealSec = +(elapsedScaledMs / SCALE / 1000).toFixed(2);

  return {
    mode,
    steps: STEPS.length,
    measuredScaledMs: +elapsedScaledMs.toFixed(1),
    equivalentRealSec: equivRealSec,
    correctlyCompressed,
    misTargeted,
    coordinatorStats: coord.getStats()
  };
}

const results = [];
for (const m of ['STANDARD', 'TURBO_STRICT', 'TURBO_OPTIMISTIC']) {
  results.push(await runMode(m));
}

const baseSec = results[0].equivalentRealSec;
for (const r of results) {
  r.speedupPct = +(((baseSec - r.equivalentRealSec) / baseSec) * 100).toFixed(2);
}

const outDir = path.join(process.cwd(), 'paper', 'data', 'v25');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(
  process.env.OSWYN_OUT || path.join(outDir, 'exp2-turbo-pipeline-harness.json'),
  JSON.stringify({ scale: SCALE, summaryScale: SUMMARY_SCALE, callScale: CALL_SCALE, steps: STEPS, results }, null, 2)
);

console.log('=== EXP 2: REAL-RUNTIME TURBO COORDINATOR HARNESS (12 STEPS) ===');
for (const r of results) {
  console.log(
    `${r.mode.padEnd(17)} | equiv=${r.equivalentRealSec}s (speedup ${r.speedupPct >= 0 ? '+' : ''}${r.speedupPct}%) | compressed=${r.correctlyCompressed}/${r.steps} | misTargeted=${r.misTargeted} | deferred=${r.coordinatorStats.deferredApplies}`
  );
}
