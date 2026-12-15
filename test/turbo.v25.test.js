import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TurboStreamCoordinator,
  TURBO_ORDER_CALL_FIRST,
  TURBO_ORDER_SUMMARY_FIRST,
  detectThinkingActive,
  resolveTurboOrdering,
  extractOwnToolCallIds,
  stableArgsKey
} from '../lib/core/turbo.js';
import { apply as applyOswyn, getTurboCoordinator, seenToolResults } from '../lib/index.js';
import {
  measureAssistantStreamTiming,
  computeTimingFromEvents,
  mergeTimingStats,
  aggregateTimingStats
} from '../lib/core/timing.js';
import { protocolText } from '../lib/prompts/index.js';
import { buildNudgePromptText, buildAdaptiveNudgeNotice } from '../lib/prompts/nudge.js';
import { applyFromAssistantMessage } from '../lib/presets/standard.js';
import { CONFIG_DEFAULTS } from '../lib/config.js';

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
  it('ships turboMode off by default (temporarily hidden due to protocol limits), still honors explicit opt-in', () => {
    assert.equal(CONFIG_DEFAULTS.turboMode, false);
    assert.equal(CONFIG_DEFAULTS.turboKeepSummaryFirstWhenThinking, true);
    assert.equal(CONFIG_DEFAULTS.turboAwaitSummaryBeforeNextSend, true);
    assert.equal(resolveTurboOrdering(CONFIG_DEFAULTS, false), TURBO_ORDER_SUMMARY_FIRST);
    assert.equal(resolveTurboOrdering(CONFIG_DEFAULTS, true), TURBO_ORDER_SUMMARY_FIRST);
    assert.equal(resolveTurboOrdering({ turboMode: true }, false), TURBO_ORDER_CALL_FIRST);
    assert.equal(resolveTurboOrdering({ turboMode: true, turboKeepSummaryFirstWhenThinking: true }, true), TURBO_ORDER_SUMMARY_FIRST);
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

  it('measures awaitWaitMsTotal and tailWaitMsTotal when summary finishes after tool execution', async () => {
    const coord = new TurboStreamCoordinator({ awaitSummaryBeforeNextSend: true });
    const t0 = Date.now();
    const toolPromise = coord.onToolCallReady('1:4', {
      callIds: ['call_4'],
      dispatchFn: () => new Promise((resolve) => setTimeout(() => resolve('fast'), 15)),
      nowMs: t0
    });
    setTimeout(() => {
      coord.onSummaryComplete('1:4', {
        seq: 9,
        message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'call_4' }, { type: 'text', text: '```result-summary\nreplace\n- slow summary\n```' }] },
        turn: 1,
        step: 4
      });
    }, 55);

    await toolPromise;
    const { ready } = await coord.beforeNextSend();
    assert.equal(ready.length, 1);
    const stats = coord.getStats();
    assert.equal(stats.summaryCompletedAfterTool, 1);
    assert.ok(stats.awaitWaitMsTotal >= 15, `expected awaitWaitMsTotal >= 15, got ${stats.awaitWaitMsTotal}`);
    assert.ok(stats.tailWaitMsTotal >= 15, `expected tailWaitMsTotal >= 15, got ${stats.tailWaitMsTotal}`);
  });

  it('computes exact extraOutputMs, turboSavedMs, turboWaitMs, and netExtraMs from DSH stream chunks and tool timestamps', () => {
    const events = [
      // Step 1: summary-first (thinking fallback) -> 305ms extra output, 0 turbo saved
      {
        seq: 1,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          stream: [
            { type: 'reasoning-chunks', time0: 1000, dt: [100, 200], texts: ['plan ', 'now'] },
            { type: 'text-chunks', time0: 1300, dt: [105, 200], texts: ['```result-summary\nreplace\n', '- prev summary\n```'] },
            { type: 'tool-call-chunks', time0: 1605, dt: [50, 50] }
          ]
        }
      },
      // Step 2: call-first (Turbo) -> 600ms trailing summary, 400ms tool exec -> 400ms saved, 200ms wait
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 2,
          stream: [
            { type: 'tool-call-chunks', time0: 2000, dt: [80] },
            { type: 'text-chunks', time0: 2080, dt: [250, 350], texts: ['```result-summary\ntruncate keep 10 lines\n', '- trimmed\n```'] }
          ]
        }
      },
      { seq: 3, type: 'tool/call', ts: 2100, data: { turn: 1, step: 2, callId: 'c2' } },
      { seq: 4, type: 'tool/result', ts: 2500, data: { turn: 1, step: 2 } }
    ];

    const m1 = measureAssistantStreamTiming(events[0]);
    assert.equal(m1.extraOutputMs, 305);
    assert.equal(m1.isCallFirst, false);
    assert.equal(m1.hasReasoning, true);

    const m2 = measureAssistantStreamTiming(events[1]);
    assert.equal(m2.extraOutputMs, 600);
    assert.equal(m2.trailingSummaryMs, 600);
    assert.equal(m2.isCallFirst, true);

    const timing = computeTimingFromEvents(events);
    assert.equal(timing.extraOutputMs, 905);
    assert.equal(timing.extraOutputSteps, 2);
    assert.equal(timing.stepsSummaryFirst, 1);
    assert.equal(timing.thinkingFallbacks, 1);
    assert.equal(timing.stepsCallFirst, 1);
    assert.equal(timing.turboSavedMs, 400);
    assert.equal(timing.turboWaitMs, 200);
    assert.equal(timing.netExtraMs, 505);
    assert.equal(timing.summaryCompletedAfterTool, 1);

    const merged = mergeTimingStats(timing, { overlappedMsTotal: 450, awaitWaitMsTotal: 250, stepsCallFirst: 1 });
    assert.equal(merged.turboSavedMs, 450);
    assert.equal(merged.turboWaitMs, 250);
    assert.equal(merged.netExtraMs, 455);

    const globalAgg = aggregateTimingStats([timing, merged]);
    assert.equal(globalAgg.extraOutputMs, 1810);
    assert.equal(globalAgg.turboSavedMs, 850);
    assert.equal(globalAgg.turboWaitMs, 450);
    assert.equal(globalAgg.netExtraMs, 960);
  });

  it('allows call-first parallel mode on thinking-capable models when the prior step emitted no thinking block', () => {
    // Model name & session header say thinking-capable, but last assistant message had NO thinking block
    assert.equal(detectThinkingActive({
      context: { model: 'deepseek-reasoner' },
      session: { header: { reasoning: true, model: 'deepseek-reasoner' } },
      lastAssistantMessage: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] }
    }), false);

    // Whitespace-only reasoning block does NOT count as active thinking
    assert.equal(detectThinkingActive({
      context: { model: 'deepseek-reasoner' },
      lastAssistantMessage: { role: 'assistant', content: [{ type: 'reasoning', text: '   ' }, { type: 'text', text: 'ok' }] }
    }), false);

    // Non-empty reasoning block DOES trigger thinking fallback
    assert.equal(detectThinkingActive({
      context: { model: 'deepseek-reasoner' },
      lastAssistantMessage: { role: 'assistant', content: [{ type: 'reasoning', text: 'checking invariants' }, { type: 'text', text: 'ok' }] }
    }), true);

    // Prompt explicitly instructs call-first, not stopping after tool call, and skipping short results
    const prompt = protocolText('native', { turboOrdering: TURBO_ORDER_CALL_FIRST, turboKeepSummaryFirstWhenThinking: true });
    assert.ok(prompt.includes('do NOT stop generating immediately after the tool call'));
    assert.ok(prompt.includes('multi-tool steps'));
    assert.ok(prompt.includes('Skip Short Results'));
  });

  it('executes parallel read-only tools speculatively mid-stream and reuses results in tools/execute without double execution', async () => {
    const handlers = new Map();
    const on = (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    };

    let readExecCount = 0;
    let readStartedAt = 0;
    let bashExecCount = 0;
    let runCodeExecCount = 0;

    const toolsRegistry = {
      read_file: {
        parallel: true,
        execute: async (args) => {
          readExecCount += 1;
          readStartedAt = Date.now();
          await new Promise((r) => setTimeout(r, 35));
          return { content: `file:${args.path}` };
        }
      },
      bash: {
        parallel: false,
        execute: async (args) => {
          bashExecCount += 1;
          return { stdout: args.cmd };
        }
      },
      run_code: {
        parallel: true,
        execute: async () => {
          runCodeExecCount += 1;
          return { ok: true };
        }
      }
    };

    const ctx = {
      on,
      effect: (fn) => fn(),
      tools: {
        register: () => {},
        executionMode: (exec) => ({ kind: toolsRegistry[exec.name]?.parallel ? 'parallel' : 'exclusive' }),
        guardReason: () => undefined,
        resolveExecution: (name) => toolsRegistry[name]
      },
      systemPrompt: { section: () => () => {} },
      sessions: {},
      logger: { info: () => {}, warn: () => {}, debug: () => {} }
    };

    applyOswyn(ctx, { enabled: true, turboMode: true });

    const session = makeMockSession([]);
    session.id = 'turbo-spec-e2e-' + Date.now();
    const agent = { session };
    const emitStream = (frame) => {
      for (const fn of handlers.get('agent/assistant-stream') || []) {
        fn({ agent, frame });
      }
    };
    const runToolsExecute = async (exec, fallback) => {
      const list = handlers.get('tools/execute') || [];
      let idx = 0;
      const next = async () => {
        if (idx < list.length) {
          const fn = list[idx++];
          return fn(exec, next);
        }
        return fallback();
      };
      return next();
    };

    // 1. Stream starts and emits a parallel read_file tool-call, an exclusive bash tool-call, and run_code
    emitStream({ type: 'start', attemptId: 'att-1', turn: 1, step: 2 });
    emitStream({
      type: 'chunk',
      attemptId: 'att-1',
      chunk: {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: 'call_read_1', name: 'read_file', arguments: '{"path":"a.js"}' }
      }
    });
    emitStream({
      type: 'chunk',
      attemptId: 'att-1',
      chunk: {
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: 'call_bash_1', name: 'bash', arguments: '{"cmd":"ls"}' }
      }
    });
    emitStream({
      type: 'chunk',
      attemptId: 'att-1',
      chunk: {
        type: 'block-end',
        index: 2,
        block: { type: 'tool-call', id: 'call_ptc_1', name: 'run_code', arguments: '{"code":"1+1"}' }
      }
    });

    // Simulate trailing summary / remaining stream tokens taking 25ms BEFORE stream ends
    await new Promise((r) => setTimeout(r, 25));
    const streamEndAt = Date.now();
    emitStream({ type: 'end', attemptId: 'att-1', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } });

    // Verify read_file ALREADY started mid-stream, while bash & run_code did NOT
    assert.equal(readExecCount, 1);
    assert.ok(readStartedAt > 0 && readStartedAt < streamEndAt, 'read_file should start before stream end');
    assert.equal(bashExecCount, 0);
    assert.equal(runCodeExecCount, 0);

    // 2. DSH invokes tools/execute waterfall for all 3 calls
    const readRes = await runToolsExecute(
      { callId: 'call_read_1', name: 'read_file', arguments: { path: 'a.js' }, agent },
      async () => ({ isError: false, value: await toolsRegistry.read_file.execute({ path: 'a.js' }) })
    );
    assert.deepEqual(readRes, { isError: false, value: { content: 'file:a.js' } });
    assert.equal(readExecCount, 1, 'speculative read_file result must be reused without executing twice');

    const bashRes = await runToolsExecute(
      { callId: 'call_bash_1', name: 'bash', arguments: { cmd: 'ls' }, agent },
      async () => ({ isError: false, value: await toolsRegistry.bash.execute({ cmd: 'ls' }) })
    );
    assert.deepEqual(bashRes, { isError: false, value: { stdout: 'ls' } });
    assert.equal(bashExecCount, 1);

    const ptcRes = await runToolsExecute(
      { callId: 'call_ptc_1', name: 'run_code', arguments: { code: '1+1' }, agent },
      async () => ({ isError: false, value: await toolsRegistry.run_code.execute({ code: '1+1' }) })
    );
    assert.deepEqual(ptcRes, { isError: false, value: { ok: true } });
    assert.equal(runCodeExecCount, 1);

    const stats = getTurboCoordinator(session, { turboMode: true }).getStats();
    assert.equal(stats.earlyDispatches, 1);
    assert.ok(stats.overlappedMsTotal >= 15, `expected real overlappedMs >= 15, got ${stats.overlappedMsTotal}`);
  });

  it('aborts speculative calls on stream abandonment or argument mismatch', async () => {
    const coord = new TurboStreamCoordinator();
    let aborted = false;
    const ac = new AbortController();
    ac.signal.addEventListener('abort', () => { aborted = true; });

    coord.startSpeculativeCall('c_ab', {
      stepKey: '1:5',
      name: 'read_file',
      argsKey: stableArgsKey({ path: 'x.js', offset: 0 }),
      abortController: ac,
      dispatchFn: () => new Promise((r) => setTimeout(() => r({ isError: false, value: 'ok' }), 80))
    });
    coord.abortStepSpeculativeCalls('1:5');
    assert.equal(aborted, true);
    assert.equal(coord.consumeSpeculativeCall('c_ab', { name: 'read_file', argsKey: stableArgsKey({ offset: 0, path: 'x.js' }) }), null);

    // Mismatched args abort and return null
    let mismatchAborted = false;
    const ac2 = new AbortController();
    ac2.signal.addEventListener('abort', () => { mismatchAborted = true; });
    coord.startSpeculativeCall('c_mm', {
      stepKey: '1:6',
      name: 'read_file',
      argsKey: stableArgsKey({ path: 'x.js' }),
      abortController: ac2,
      dispatchFn: () => new Promise((r) => setTimeout(() => r({ isError: false, value: 'ok' }), 80))
    });
    const hit = coord.consumeSpeculativeCall('c_mm', { name: 'read_file', argsKey: stableArgsKey({ path: 'y.js' }) });
    assert.equal(hit, null);
    assert.equal(mismatchAborted, true);
  });

  it('keeps system prompt byte-identical across thinking and non-thinking steps (KV-cache safe) and lets turboKeepSummaryFirstWhenThinking only control the extra hint', () => {
    const capturePromptText = (cfg, events) => {
      let sectionDef = null;
      const ctx = {
        on: () => () => {},
        effect: (fn) => fn(),
        tools: { register: () => {} },
        systemPrompt: { section: (def) => { sectionDef = def; return () => {}; } },
        sessions: {},
        logger: { info: () => {}, warn: () => {}, debug: () => {} }
      };
      applyOswyn(ctx, { enabled: true, ...cfg });
      const sess = makeMockSession(events);
      return sectionDef.text({ session: sess });
    };

    const withThinkingEvents = [
      { seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'deep thought' }, { type: 'text', text: 'hi' }] } } }
    ];
    const withoutThinkingEvents = [
      { seq: 0, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } }
    ];

    // With turboKeepSummaryFirstWhenThinking=true: identical prompt regardless of prior thinking block, includes extra hint
    const p1Think = capturePromptText({ turboMode: true, turboKeepSummaryFirstWhenThinking: true }, withThinkingEvents);
    const p1Plain = capturePromptText({ turboMode: true, turboKeepSummaryFirstWhenThinking: true }, withoutThinkingEvents);
    assert.equal(p1Think, p1Plain, 'system prompt must stay byte-identical across steps to protect KV cache');
    assert.ok(p1Think.includes('Turbo Mode — Call-First Pipeline'));
    assert.ok(p1Think.includes('You decide the output order on each step'));
    assert.ok(p1Think.includes('Thinking-Mode Exception'));

    // With turboKeepSummaryFirstWhenThinking=false: still byte-identical across steps, omits extra hint
    const p2Think = capturePromptText({ turboMode: true, turboKeepSummaryFirstWhenThinking: false }, withThinkingEvents);
    const p2Plain = capturePromptText({ turboMode: true, turboKeepSummaryFirstWhenThinking: false }, withoutThinkingEvents);
    assert.equal(p2Think, p2Plain);
    assert.ok(p2Think.includes('Turbo Mode — Call-First Pipeline'));
    assert.ok(!p2Think.includes('Thinking-Mode Exception'));
  });

  it('seenToolResults ignores synthetic oswyn-nudge user messages so auto-discard still sees failed tool results', () => {
    const sess = makeMockSession([
      { seq: 68, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash' }] } } },
      { seq: 72, type: 'tool/result', data: { message: { role: 'tool', source: { toolName: 'bash', callId: 'c1' }, content: [{ type: 'text', text: '[stderr]\nFAILING WITH CODE 2\n[exit code: 2]' }] } } },
      { seq: 75, type: 'user/message', data: { role: 'user', source: { kind: 'oswyn-nudge' }, content: [{ type: 'text', text: '[⚡ DSH-OSWYN 精炼提醒]' }] } },
      { seq: 76, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'oswyn_stats' }] } } }
    ]);
    const seen = seenToolResults(sess);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].seq, 72);
  });

  it('dispatches earlier tool-call mid-stream on next block-start when provider defers block-end (OpenAI completions)', async () => {
    const handlers = new Map();
    const on = (event, fn) => {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    };
    const starts = [];
    const toolImpl = {
      execute: async (args) => {
        starts.push({ path: args.file_path, ts: Date.now() });
        await new Promise((r) => setTimeout(r, 25));
        return { ok: args.file_path };
      }
    };
    const ctx = {
      on,
      effect: (fn) => fn(),
      tools: {
        register: () => {},
        executionMode: () => ({ kind: 'parallel' }),
        guardReason: () => undefined,
        resolveExecution: () => toolImpl
      },
      systemPrompt: { section: () => () => {} },
      sessions: {},
      logger: { info: () => {}, warn: () => {}, debug: () => {} }
    };
    applyOswyn(ctx, { enabled: true, turboMode: true });
    const session = makeMockSession([]);
    session.id = 'turbo-openai-delta-' + Date.now();
    const agent = { session };
    const emit = (frame) => {
      for (const fn of handlers.get('agent/assistant-stream') || []) fn({ agent, frame });
    };

    emit({ type: 'start', attemptId: 'oai-1', turn: 1, step: 1 });
    emit({ type: 'chunk', attemptId: 'oai-1', chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } });
    emit({ type: 'chunk', attemptId: 'oai-1', chunk: { type: 'tool-call-delta', index: 0, id: 'c_a', name: 'read', argumentsDelta: '{"file_path":"a.js"}' } });
    emit({ type: 'chunk', attemptId: 'oai-1', chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } });
    emit({ type: 'chunk', attemptId: 'oai-1', chunk: { type: 'tool-call-delta', index: 1, id: 'c_b', name: 'read', argumentsDelta: '{"file_path":"b.js"}' } });

    await new Promise((r) => setTimeout(r, 30));
    const endTs = Date.now();
    emit({ type: 'chunk', attemptId: 'oai-1', chunk: { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c_a', name: 'read', arguments: '{"file_path":"a.js"}' } } });
    emit({ type: 'chunk', attemptId: 'oai-1', chunk: { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c_b', name: 'read', arguments: '{"file_path":"b.js"}' } } });
    emit({ type: 'end', attemptId: 'oai-1', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } });
    await Promise.resolve();

    assert.equal(starts.length, 2);
    assert.equal(starts[0].path, 'a.js');
    assert.ok(starts[0].ts < endTs - 15, 'first read must start mid-stream before deferred block-end');

    const stats = getTurboCoordinator(session, { turboMode: true }).getStats();
    assert.equal(stats.earlyDispatches, 2);
    assert.ok(stats.overlappedMsTotal >= 15, `expected overlappedMsTotal >= 15, got ${stats.overlappedMsTotal}`);
  });
});
