import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TurboStreamCoordinator,
  TURBO_ORDER_CALL_FIRST,
  TURBO_ORDER_SUMMARY_FIRST,
  detectThinkingActive,
  resolveTurboOrdering,
  extractOwnToolCallIds
} from '../lib/core/turbo.js';
import { protocolText } from '../lib/prompts/index.js';
import { buildNudgePromptText, buildAdaptiveNudgeNotice } from '../lib/prompts/nudge.js';
import { applyFromAssistantMessage } from '../lib/presets/standard.js';

function makeMockSession(events = []) {
  const log = events.map((ev, idx) => ({ ...ev, seq: ev.seq ?? idx }));
  const surfaceNodes = log
    .filter((e) => ['user/message', 'assistant/message', 'tool/result'].includes(e.type))
    .map((e) => e.seq);
  return {
    id: 'turbo-test-sess',
    log,
    surface: { nodes: surfaceNodes },
    snapshotEvents() { return log.slice(); },
    eventAt(seq) { return log.find((e) => e.seq === seq) || null; },
    append(type, data, opts = {}) {
      const seq = log.length;
      const ev = { seq, type, data, ...opts };
      log.push(ev);
      if (opts?.surfaceOp?.op === 'replace') {
        const idx = surfaceNodes.indexOf(opts.surfaceOp.startSeq);
        if (idx >= 0) surfaceNodes[idx] = seq;
      } else if (['user/message', 'assistant/message', 'tool/result'].includes(type)) {
        surfaceNodes.push(seq);
      }
      return ev;
    }
  };
}

describe('OSWYN v2.5 Turbo Pipeline Mode', () => {
  it('defaults to summary-first when turboMode is false (off by default)', () => {
    assert.equal(resolveTurboOrdering({ turboMode: false }, false), TURBO_ORDER_SUMMARY_FIRST);
    assert.equal(resolveTurboOrdering({}, false), TURBO_ORDER_SUMMARY_FIRST);
    const stdPrompt = protocolText('native');
    assert.ok(stdPrompt.includes('at the start of your message'));
    assert.ok(!stdPrompt.includes('Turbo Mode'));
  });

  it('uses call-first in non-thinking mode and falls back to summary-first when thinking is active', () => {
    const cfg = { turboMode: true, turboKeepSummaryFirstWhenThinking: true };
    assert.equal(resolveTurboOrdering(cfg, false), TURBO_ORDER_CALL_FIRST);
    assert.equal(resolveTurboOrdering(cfg, true), TURBO_ORDER_SUMMARY_FIRST);

    // Explicit override: allow pure call-first even during thinking
    const pureCfg = { turboMode: true, turboKeepSummaryFirstWhenThinking: false };
    assert.equal(resolveTurboOrdering(pureCfg, true), TURBO_ORDER_CALL_FIRST);
  });

  it('detects thinking mode from context flags, model name, or assistant reasoning blocks', () => {
    assert.equal(detectThinkingActive({ context: { thinking: true } }), true);
    assert.equal(detectThinkingActive({ context: { model: 'deepseek-reasoner' } }), true);
    assert.equal(detectThinkingActive({ lastAssistantMessage: { reasoning_content: 'step by step' } }), true);
    assert.equal(detectThinkingActive({ lastAssistantMessage: { content: [{ type: 'thinking', text: 'plan' }] } }), true);
    assert.equal(detectThinkingActive({ context: { model: 'deepseek-v4.1-flash' }, lastAssistantMessage: { content: 'plain' } }), false);
  });

  it('generates call-first protocol and nudge prompts when turboOrdering is call-first', () => {
    const prompt = protocolText('native', {
      turboOrdering: TURBO_ORDER_CALL_FIRST,
      turboKeepSummaryFirstWhenThinking: true
    });
    assert.ok(prompt.includes('Turbo Mode — Call-First Pipeline'));
    assert.ok(prompt.includes('emit your next tool call **FIRST**'));
    assert.ok(prompt.includes('Thinking-Mode Exception'));

    const nudge = buildAdaptiveNudgeNotice('contractual', [{ toolName: 'bash', chars: 2400 }], {
      reportedChars: 2400,
      turboOrdering: TURBO_ORDER_CALL_FIRST
    });
    assert.ok(nudge.includes('下一次工具调用后立即附带'));

    const errNudge = buildNudgePromptText([{ isError: true, lines: 25, chars: 900, inputChars: 120, toolName: 'bash' }], {
      turboOrdering: TURBO_ORDER_CALL_FIRST
    });
    assert.ok(errNudge.includes('在下一次工具调用后附带'));
  });

  it('isolates own newly-dispatched tool result so trailing summary always replaces R_{t-1}', () => {
    // Timeline in Turbo mode:
    // seq 0: user prompt
    // seq 1: tool/result R_{t-1} (call_prev) — large noisy log (should be compressed!)
    // seq 2: tool/result R_t (call_new) — already finished and appended early!
    // seq 3: assistant/message containing tool-call(call_new) + trailing result-summary
    const noisyPrev = Array.from({ length: 40 }, (_, i) => `prev log line ${i}: payload data xxxxxxxxxxxx`).join('\n');
    const freshCurr = Array.from({ length: 30 }, (_, i) => `fresh curr result ${i}: must not be touched`).join('\n');

    const session = makeMockSession([
      { seq: 0, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'check logs' }] } },
      { seq: 1, type: 'tool/result', data: { message: { role: 'tool', source: { toolName: 'bash', callId: 'call_prev' }, content: [{ type: 'text', text: noisyPrev }] } } },
      { seq: 2, type: 'tool/result', data: { message: { role: 'tool', source: { toolName: 'bash', callId: 'call_new' }, content: [{ type: 'text', text: freshCurr }] } } }
    ]);

    const assistantMsg = {
      role: 'assistant',
      content: [
        { type: 'tool-call', callId: 'call_new', name: 'bash', arguments: '{"cmd":"ls"}' },
        { type: 'text', text: '```result-summary\nreplace\n- prev log checked: 0 errors\n```' }
      ]
    };
    const ownIds = extractOwnToolCallIds(assistantMsg);
    assert.deepEqual(ownIds, ['call_new']);

    // Even with assistantSeq = 3 (after seq 2), target MUST resolve to seq 1 (call_prev), NEVER seq 2 (call_new)
    const res = applyFromAssistantMessage(session, assistantMsg, 3, {});
    assert.equal(res.applied.length, 1);
    assert.equal(res.applied[0].seq, 1);
    assert.equal(res.applied[0].callId, 'call_prev');
  });

  it('overlaps tool execution with trailing summary streaming and awaits cleanly before next send', async () => {
    const coord = new TurboStreamCoordinator({ awaitSummaryBeforeNextSend: true });
    let toolFinished = false;
    const t0 = Date.now();

    // Tool call finishes streaming at t=0 -> immediately dispatched (takes 45ms)
    const toolPromise = coord.onToolCallReady('1:2', {
      callIds: ['call_2'],
      dispatchFn: () => new Promise((resolve) => setTimeout(() => { toolFinished = true; resolve('ok'); }, 45)),
      nowMs: t0
    });

    // Trailing summary finishes streaming at t=25ms (while tool is still running!)
    setTimeout(() => {
      coord.onSummaryComplete('1:2', {
        seq: 5,
        message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'call_2' }, { type: 'text', text: '```result-summary\nreplace\n- ok\n```' }] },
        turn: 1,
        step: 2
      });
    }, 25);

    await toolPromise;
    assert.equal(toolFinished, true);

    const { ready, deferredCount } = await coord.beforeNextSend();
    assert.equal(deferredCount, 0);
    assert.equal(ready.length, 1);
    assert.deepEqual(ready[0].excludeCallIds, ['call_2']);

    const stats = coord.getStats();
    assert.equal(stats.earlyDispatches, 1);
    assert.equal(stats.summaryCompletedBeforeTool, 1);
    assert.ok(stats.overlappedMsTotal >= 15, `expected overlappedMs >= 15, got ${stats.overlappedMsTotal}`);
  });

  it('supports optimistic non-blocking beforeNextSend (defers summary when tool finishes first)', async () => {
    const coord = new TurboStreamCoordinator({ awaitSummaryBeforeNextSend: false });
    coord.onToolCallReady('1:3', {
      callIds: ['call_3'],
      dispatchFn: async () => 'instant_result'
    });
    // Tool finished immediately, summary has NOT completed yet
    const { ready, deferredCount } = await coord.beforeNextSend({ awaitSummary: false });
    assert.equal(ready.length, 0);
    assert.equal(deferredCount, 1);
    assert.equal(coord.getStats().deferredApplies, 1);
  });
});
