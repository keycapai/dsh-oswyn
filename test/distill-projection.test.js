/**
 * dsh-oswyn — deep distillation as a message projection.
 *
 * These lock the contract that makes the feature real: a distill decision must
 * change MESSAGE CONTENT only (same node, same identity), leave the current turn
 * byte-identical, and be idempotent so re-deriving a session is stable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OSWYN_DISTILL_EVENT,
  oswynDistillProjection,
  buildDistillReplacements,
  distillAssistantMessage,
  distillToolMessage,
  measureRedundantSystemPrompt,
  buildSystemConsolidationPlan,
  buildSystemMessageFromAssembly
} from '../lib/core/distill-projection.js';
import { apply as applyOswyn, executeTurnDistillNow } from '../lib/index.js';

const pairs = () => ([
  { seq: 0, type: 'system/message', message: { role: 'system', content: 'sys' } },
  { seq: 1, type: 'user/message', message: { role: 'user', content: 'first question' } },
  { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: '<think>secret</think>visible answer' }], tool_calls: [{ id: 'c1' }] } },
  { seq: 3, type: 'tool/result', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(5000) }] } },
  { seq: 4, type: 'user/message', message: { role: 'user', content: 'current question' } },
  { seq: 5, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: '<think>live</think>current answer' }] } },
]);

test('distill [1]: historical assistant messages lose reasoning but keep tool pairing', () => {
  const out = distillAssistantMessage({
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'long private reasoning' },
      { type: 'text', text: '<think>hidden</think>answer' },
      { type: 'tool-call', id: 'x' },
    ],
    tool_calls: [{ id: 'x' }],
  });
  assert.ok(out, 'must change');
  // Reasoning is the token hog and is safe to drop.
  assert.equal(out.content.some((b) => b.type === 'reasoning'), false);
  assert.deepEqual(out.content[0], { type: 'text', text: 'answer' });
  // Tool calls MUST survive: the kernel projection cannot drop the paired
  // tool/result nodes, so removing the call would orphan them.
  assert.ok(Array.isArray(out.tool_calls) && out.tool_calls.length === 1);
  assert.ok(out.content.some((b) => b.type === 'tool-call'));
});

test('distill [2]: historical tool results collapse to a short placeholder', () => {
  const out = distillToolMessage({ role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'y'.repeat(4000) }] });
  assert.ok(out);
  assert.equal(out.toolCallId, 'c1', 'pairing fields must survive');
  assert.match(out.content[0].text, /已蒸馏省略/);
  assert.ok(out.content[0].text.length < 80);
});

test('distill [3]: the current turn is never touched', () => {
  const repl = buildDistillReplacements(pairs());
  const seqs = repl.map((r) => r.seq);
  assert.deepEqual(seqs, [2, 3], 'only historical assistant + tool nodes change');
  assert.equal(seqs.includes(4), false, 'current user prompt untouched');
  assert.equal(seqs.includes(5), false, 'current assistant answer untouched');
});

test('distill [4]: distillation is idempotent', () => {
  const repl = buildDistillReplacements(pairs());
  // Feed the replaced content back in: a second pass must produce no further change.
  const again = buildDistillReplacements(pairs().map((p) => {
    const hit = repl.find((r) => r.seq === p.seq);
    return hit ? { ...p, message: hit.message } : p;
  }));
  assert.deepEqual(again, [], 're-distilling an already distilled surface must be a no-op');
});

test('distill [5]: the projection rejects a seq that is not on the surface', () => {
  assert.throws(() => oswynDistillProjection.project(
    { type: OSWYN_DISTILL_EVENT, data: { replacements: [{ seq: 99, message: { role: 'assistant', content: 'x' } }] } },
    { nodes: [0, 1], events: [], baseSeq: 0, messages: new Map() }
  ), /not a current surface node/);
});

test('distill [6]: the projection returns the replacement map keyed by seq', () => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'compact' }] };
  const map = oswynDistillProjection.project(
    { type: OSWYN_DISTILL_EVENT, data: { replacements: [{ seq: 2, message }] } },
    { nodes: [0, 1, 2], events: [], baseSeq: 0, messages: new Map() }
  );
  assert.equal(map.size, 1);
  assert.deepEqual(map.get(2), message);
});

test('distill [7]: windowed replay (baseSeq > 0) skips pre-window seqs without throwing', () => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'compact' }] };
  const map = oswynDistillProjection.project(
    {
      type: OSWYN_DISTILL_EVENT,
      data: {
        replacements: [
          { seq: 2, message },
          { seq: 12, message }
        ]
      }
    },
    { nodes: [10, 11, 12], events: [], baseSeq: 10, messages: new Map() }
  );
  assert.equal(map.size, 1);
  assert.deepEqual(map.get(12), message);
});

test('distill [8]: tiny tool results are not inflated by the placeholder', () => {
  const out = distillToolMessage({ role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] });
  assert.equal(out, null);
});

test('distill [9]: ignorable oswyn/distill folds cleanly both with and without the projection registered', async () => {
  const { foldSurface, deriveEventMessage } = await import('./fixtures/kernel-surface.js');
  const events = [
    { seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: 'q1' }] } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'long thought' }, { type: 'text', text: 'a1' }] } } },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: 'q2' }] } },
    {
      seq: 4,
      type: OSWYN_DISTILL_EVENT,
      ignorable: true,
      data: {
        replacements: [
          { seq: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } }
        ]
      }
    }
  ];

  // With projection registered: seq 2 derives to the distilled message.
  const withProj = foldSurface(events, [oswynDistillProjection]);
  const derivedWith = deriveEventMessage(events[2], withProj.projectedMessages);
  assert.deepEqual(derivedWith.content, [{ type: 'text', text: 'a1' }]);

  // Without projection registered (e.g. plugin disabled / plain reader): ignorable event does not crash fold.
  const withoutProj = foldSurface(events, []);
  const derivedWithout = deriveEventMessage(events[2], withoutProj.projectedMessages);
  assert.equal(derivedWithout.content.length, 2, 'original message remains intact when plugin is absent');
});

test('distill [10]: historical assistant tool-call arguments (content blocks + tool_calls) are compressed safely and idempotently', () => {
  const longCode = 'const x = ' + '1+'.repeat(200) + '0;';
  const msg = {
    role: 'assistant',
    reasoning_content: 'private deep reasoning',
    content: [
      { type: 'reasoning', text: 'chain of thought' },
      { type: 'text', text: 'Running script' },
      { type: 'tool-call', callId: 'c1', name: 'run_code', arguments: JSON.stringify({ path: 'a.js', code: longCode, retries: 2 }) }
    ],
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'run_code', arguments: JSON.stringify({ path: 'a.js', code: longCode, retries: 2 }) } }
    ]
  };
  const first = distillAssistantMessage(msg);
  assert.ok(first, 'must compress reasoning and tool-call arguments');
  assert.equal('reasoning_content' in first, false, 'reasoning_content must be stripped');
  assert.equal(first.content.some((b) => b.type === 'reasoning'), false);

  const callBlock = first.content.find((b) => b.type === 'tool-call');
  assert.ok(callBlock, 'tool-call block must remain for pairing');
  const parsedBlockArgs = JSON.parse(callBlock.arguments);
  assert.equal(parsedBlockArgs.path, 'a.js', 'short key value should not be inflated');
  assert.equal(parsedBlockArgs.code, '[oswyn: 已蒸馏省略]', 'oversized arg must be distilled');
  assert.equal(parsedBlockArgs.retries, 2, 'numeric arg preserved');

  const parsedOpenAiArgs = JSON.parse(first.tool_calls[0].function.arguments);
  assert.equal(parsedOpenAiArgs.code, '[oswyn: 已蒸馏省略]', 'OpenAI tool_calls arguments must also be distilled');

  // Second pass must be idempotent (returns null).
  assert.equal(distillAssistantMessage(first), null, 'tool-call arg distillation must be idempotent');
});

test('distill [11]: history_recall works after oswyn/distill, recalls post-intra-step-compression results by default, and reinstates surface', async () => {
  const { MockSession } = await import('./fixtures/mock-session.js');
  const { registerHistoryRecallTool } = await import('../lib/tools/history-recall.js');
  const { collectSurfaceMessages } = await import('../lib/session/surface.js');

  const tools = {};
  registerHistoryRecallTool({ tools: { register: (t) => { tools[t.name] = t; } } });
  const historyRecall = tools['history_recall'];

  const session = new MockSession([oswynDistillProjection]);
  session.seed('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' });
  // Turn 1
  session.seed('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Inspect logs' }] }, { surfaceOp: 'append' });
  const longCmd = 'grep -rn "CRITICAL_TOKEN" ' + '/var/log/service/'.repeat(10);
  session.seed('assistant/message', {
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Step 1 private reasoning: need to inspect service logs carefully' },
        { type: 'tool-call', callId: 'call_log_1', name: 'bash', arguments: JSON.stringify({ command: longCmd }) }
      ]
    }
  }, { surfaceOp: 'append' });
  const rawOutput = 'RAW_LINE_0\n' + 'LOG_NOISE '.repeat(400) + '\nRAW_TAIL_NEEDLE=98765';
  const origToolEv = session.seed('tool/result', {
    message: {
      role: 'tool',
      source: { toolName: 'bash', callId: 'call_log_1' },
      content: [{ type: 'text', text: rawOutput }]
    }
  }, { surfaceOp: 'append' });

  // Intra-step compression replaces origToolEv on the surface with a compact summary.
  const intraCompressedText = '[oswyn-meta: before=4050 after=120 keep=0 mode=replace seq=' + origToolEv.seq + ']\n- Found CRITICAL_TOKEN in worker.log (count=3, errCode=E42)';
  session.append('tool/result', {
    message: {
      role: 'tool',
      source: { toolName: 'bash', callId: 'call_log_1' },
      content: [{ type: 'text', text: intraCompressedText }]
    }
  }, {
    surfaceOp: { op: 'replace', startSeq: origToolEv.seq, endSeq: origToolEv.seq },
    sourceEventSeqs: [origToolEv.seq]
  });

  session.seed('assistant/message', {
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Step 2 reasoning: summarizing error E42' },
        { type: 'text', text: 'Found 3 occurrences of CRITICAL_TOKEN (errCode=E42).' }
      ]
    }
  }, { surfaceOp: 'append' });

  // Turn 2 opens
  session.seed('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Recall turn 1 details' }] }, { surfaceOp: 'append' });

  // Apply v2.4 turn distillation via oswyn/distill projection
  const surfaceBefore = collectSurfaceMessages(session);
  const replacements = buildDistillReplacements(surfaceBefore);
  assert.ok(replacements.length >= 3, 'assistant messages and tool result in Turn 1 must all be distilled');
  session.append(OSWYN_DISTILL_EVENT, { replacements }, { ignorable: true });

  // Verify projected surface has distilled BOTH thinking AND tool call args AND tool result
  const distilledMsgs = session.deriveMessages();
  const distilledStep1Assistant = distilledMsgs[2];
  assert.equal(distilledStep1Assistant.content.some((b) => b.type === 'reasoning'), false, 'thinking stripped in distilled surface');
  const distilledCallBlock = distilledStep1Assistant.content.find((b) => b.type === 'tool-call');
  assert.equal(JSON.parse(distilledCallBlock.arguments).command, '[oswyn: 已蒸馏省略]', 'tool-call args distilled in surface');
  const distilledToolMsg = distilledMsgs[3];
  assert.match(distilledToolMsg.content[0].text, /历史工具输出已蒸馏省略/, 'tool result distilled in surface');

  const exec = { agent: { session } };

  // 1. Recall thinking after oswyn/distill
  const recallThink = historyRecall.execute({ round: 1, mode: 'think' }, exec);
  assert.equal(recallThink.found, true);
  assert.ok(recallThink.text.includes('Step 1 private reasoning'), 'must recall reasoning block after oswyn/distill');
  assert.ok(recallThink.text.includes('Step 2 reasoning'), 'must recall step 2 reasoning');
  assert.ok(!recallThink.text.includes('CRITICAL_TOKEN in worker.log'), 'think mode must not include tool output');
  assert.equal(session.activeRecalls.get(1), 'think', 'activeRecalls must record think mode');

  // 2. Recall tools (default original: false) -> MUST return post-intra-step-compression result!
  const recallTool = historyRecall.execute({ round: 1, mode: 'tool' }, exec);
  assert.equal(recallTool.found, true);
  assert.equal(recallTool.isOriginal, false);
  assert.ok(recallTool.text.includes('Call call_log_1: bash'), 'must recall content-embedded tool-call');
  assert.ok(recallTool.text.includes('CRITICAL_TOKEN'), 'must recall original command arg');
  assert.ok(recallTool.text.includes('[oswyn-meta:'), 'default history_recall must return intra-step compressed tool result');
  assert.ok(recallTool.text.includes('errCode=E42'), 'must contain intra-step compressed summary text');
  assert.ok(!recallTool.text.includes('历史工具输出已蒸馏省略'), 'must NOT return v2.4 distill placeholder');
  assert.ok(!recallTool.text.includes('RAW_TAIL_NEEDLE=98765'), 'default must NOT return raw uncompressed output');
  assert.equal(session.activeRecalls.get(1), 'tool', 'activeRecalls must record tool mode');

  // Verify subsequent buildDistillReplacements respects session.activeRecalls and does NOT re-distill Round 1 tools
  const nextRepl = buildDistillReplacements(collectSurfaceMessages(session), { activeRecalls: session.activeRecalls });
  assert.equal(nextRepl.some((r) => r.seq === origToolEv.seq + 1), false, 'reinstated round tool result must not be immediately re-distilled');

  // 3. Recall tools with original: true -> walks sourceEventSeqs to raw uncompressed output
  const recallOrig = historyRecall.execute({ round: 1, mode: 'tool', original: true, reinstate: false }, exec);
  assert.equal(recallOrig.found, true);
  assert.equal(recallOrig.isOriginal, true);
  assert.equal('step' in recallOrig, false, 'omitted step must not be returned as null');
  assert.ok(recallOrig.text.includes('RAW_TAIL_NEEDLE=98765'), 'original: true must return raw uncompressed output');
});

test('distill [12]: synthetic user/message events (ptc-mode, tool-jobs, runtime-context) inside Turn 1 never trigger turn distillation or split rounds', async () => {
  const { partitionMessagesIntoTurns } = await import('../lib/core/projection.js');

  const singleTurnPairs = [
    { seq: 0, type: 'system/message', message: { role: 'system', content: 'sys' } },
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'start task' }] } },
    { seq: 2, type: 'user/message', message: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>...' }] } },
    { seq: 3, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'r'.repeat(8000) }, { type: 'tool-call', callId: 'c1', name: 'run_code', arguments: '{"code":"x"}' }] } },
    { seq: 4, type: 'tool/result', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'o'.repeat(8000) }] } },
    { seq: 5, type: 'user/message', message: { role: 'user', source: { kind: 'ptc-mode' }, content: [{ type: 'text', text: 'Rendered 1 image...' }] } },
    { seq: 6, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'r2'.repeat(8000) }, { type: 'text', text: 'working...' }] } },
    { seq: 7, type: 'user/message', message: { role: 'user', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job finished' }] } },
    { seq: 8, type: 'user/message', message: { role: 'user', source: { kind: 'oswyn-nudge' }, content: [{ type: 'text', text: 'nudge' }] } }
  ];

  // Still inside Turn 1: MUST NOT distill anything!
  const repl = buildDistillReplacements(singleTurnPairs);
  assert.deepEqual(repl, [], 'synthetic user messages (ptc-mode, tool-jobs, runtime-context) must not trigger turn distillation within Turn 1');

  // partitionMessagesIntoTurns must also keep all of these in Round 1 (not shift Round 1 to Round 2)
  const { turns } = partitionMessagesIntoTurns(singleTurnPairs.map((p) => p.message));
  assert.equal(turns.length, 1, 'all synthetic user/message events must stay inside Turn 1');
});

test('distill [13]: native user/message checkpoint distillation removes thinking+tools with ZERO custom events and history_recall recovers post-intra-step results', async () => {
  const { MockSession } = await import('./fixtures/mock-session.js');
  const { registerHistoryRecallTool } = await import('../lib/tools/history-recall.js');
  const { collectSurfaceMessages, appendCheckpointReplace } = await import('../lib/session/surface.js');
  const { buildTurnDistillCheckpoints } = await import('../lib/core/distill-projection.js');

  const tools = {};
  registerHistoryRecallTool({ tools: { register: (t) => { tools[t.name] = t; } } });
  const historyRecall = tools['history_recall'];

  // ZERO custom projections registered — stock DSH kernel only!
  const session = new MockSession([]);
  session.seed('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' });
  // Turn 1
  session.seed('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check logs' }] }, { surfaceOp: 'append' });
  session.seed('assistant/message', {
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Native Turn 1 deep reasoning trace: checking worker.log' },
        { type: 'tool-call', callId: 'c_native_1', name: 'bash', arguments: JSON.stringify({ command: 'cat /var/log/worker.log' }) }
      ]
    }
  }, { surfaceOp: 'append' });
  const rawToolEv = session.seed('tool/result', {
    message: {
      role: 'tool',
      source: { toolName: 'bash', callId: 'c_native_1' },
      content: [{ type: 'text', text: 'RAW_HEADER\n' + 'NOISE '.repeat(300) + '\nRAW_SECRET=424242' }]
    }
  }, { surfaceOp: 'append' });

  // Intra-step compression replaces rawToolEv on surface
  session.append('tool/result', {
    message: {
      role: 'tool',
      source: { toolName: 'bash', callId: 'c_native_1' },
      content: [{ type: 'text', text: '[oswyn-meta: before=1820 after=95 keep=0 mode=replace seq=' + rawToolEv.seq + ']\n- Intra-step summary: worker.log OK (code=E99)' }]
    }
  }, {
    surfaceOp: { op: 'replace', startSeq: rawToolEv.seq, endSeq: rawToolEv.seq },
    sourceEventSeqs: [rawToolEv.seq]
  });

  session.seed('assistant/message', {
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Native Turn 1 final reasoning' },
        { type: 'text', text: 'Checked worker.log, code=E99.' }
      ]
    }
  }, { surfaceOp: 'append' });

  // Turn 2
  session.seed('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Now recall turn 1' }] }, { surfaceOp: 'append' });

  const checkpoints = buildTurnDistillCheckpoints(collectSurfaceMessages(session));
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0].round, 1);
  const res = appendCheckpointReplace(session, checkpoints[0].startSeq, checkpoints[0].endSeq, checkpoints[0].text, {
    shadowedSeqs: checkpoints[0].shadowedSeqs
  });
  assert.equal(res.ok, true, 'native user/message checkpoint replace must succeed on stock kernel');

  // Verify ZERO oswyn/distill events exist in the log
  assert.equal(session.snapshotEvents().some((e) => e.type === OSWYN_DISTILL_EVENT), false);

  // Verify deriveMessages() dropped all historical thinking, tool-calls, and tool results
  const derived = session.deriveMessages();
  assert.equal(derived.some((m) => m.role === 'tool'), false, 'historical tool result must be removed from surface');
  assert.equal(derived.some((m) => m.role === 'assistant'), false, 'historical assistant messages replaced by compact checkpoint');
  assert.ok(derived.some((m) => Array.isArray(m.content) && m.content[0]?.text?.includes('[oswyn 轮次蒸馏 · 第 1 轮]')));

  // Verify idempotence: a second pass produces no checkpoints
  assert.deepEqual(buildTurnDistillCheckpoints(collectSurfaceMessages(session)), []);

  const exec = { agent: { session } };

  // Recall thinking from native checkpoint
  const rThink = historyRecall.execute({ round: 1, mode: 'think' }, exec);
  assert.equal(rThink.found, true);
  assert.ok(rThink.text.includes('Native Turn 1 deep reasoning trace'));

  // Recall tools (default original: false) -> post-intra-step-compression result!
  const rTool = historyRecall.execute({ round: 1, mode: 'tool' }, exec);
  assert.equal(rTool.found, true);
  assert.ok(rTool.text.includes('Intra-step summary: worker.log OK (code=E99)'));
  assert.ok(!rTool.text.includes('RAW_SECRET=424242'), 'default must return intra-step compressed result, not raw');

  // Recall tools with original: true -> raw uncompressed output!
  const rOrig = historyRecall.execute({ round: 1, mode: 'tool', original: true }, exec);
  assert.equal(rOrig.found, true);
  assert.ok(rOrig.text.includes('RAW_SECRET=424242'));
});

test('distill [14]: measureSurfaceBreakdown counts system prompt + distilled turns as compressed and undistilled turns as uncompressed', async () => {
  const { measureSurfaceBreakdown } = await import('../lib/core/distill-projection.js');
  const samplePairs = [
    { seq: 0, type: 'system/message', message: { role: 'system', content: 'S'.repeat(2900) } }, // 1000 tok
    { seq: 1, type: 'developer/message', message: { role: 'developer', content: 'D'.repeat(290) } }, // 100 tok
    // Turn 1: already distilled via native oswyn-compaction checkpoint
    { seq: 2, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'U'.repeat(290) }] } }, // 100 tok
    { seq: 3, type: 'user/message', message: { role: 'user', source: { kind: 'oswyn-compaction' }, content: [{ type: 'text', text: 'C'.repeat(580) }] } }, // 200 tok
    // Turn 2: undistilled completed turn
    { seq: 4, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Q'.repeat(290) }] } }, // 100 tok
    { seq: 5, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'A'.repeat(2900) }] } } // 1000 tok
  ];

  const bd = measureSurfaceBreakdown(samplePairs);
  assert.equal(bd.systemTokens, 1100, 'system + developer prompts counted in systemTokens');
  assert.equal(bd.distilledTurnsTokens, 300, 'distilled turn counted in distilledTurnsTokens');
  assert.equal(bd.compressedTokens, 1400, 'system prompt + distilled turns counted in compressedTokens');
  assert.equal(bd.uncompressedTokens, 1100, 'undistilled turns counted in uncompressedTokens');
  assert.equal(bd.totalTokens, 2500, 'totalTokens equals compressedTokens + uncompressedTokens');
});

test('distill [15]: isTurnIncompleteOrAwaitingAnswer excludes stopped, errored, and awaiting-answer turns', async () => {
  const { isTurnIncompleteOrAwaitingAnswer, buildTurnDistillCheckpoints } = await import('../lib/core/distill-projection.js');

  // 1. Stopped mid-tool (ends on tool/result)
  const midTool = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'check' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'c1', name: 'bash', arguments: '{}' }] } },
    { seq: 3, type: 'tool/result', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(2000) }] } }
  ];
  assert.deepEqual(isTurnIncompleteOrAwaitingAnswer(midTool), { excluded: true, reason: 'stopped_mid_tool' });

  // 2. Asked user via ask_user_question
  const askTool = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'deploy' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'tool-call', callId: 'c2', name: 'ask_user_question', arguments: '{}' }] } },
    { seq: 3, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: '请选择环境' }] } }
  ];
  assert.deepEqual(isTurnIncompleteOrAwaitingAnswer(askTool), { excluded: true, reason: 'ask_user_question' });

  // 3. Final assistant line ends with question mark (awaiting user answer)
  const questionTurn = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'refactor' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: '需要同时修改测试文件吗？' }] } }
  ];
  assert.deepEqual(isTurnIncompleteOrAwaitingAnswer(questionTurn), { excluded: true, reason: 'awaiting_answer' });

  // 4. Stopped mid-thinking (no visible final text)
  const midThink = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'analyze' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking...'.repeat(200) }] } }
  ];
  assert.deepEqual(isTurnIncompleteOrAwaitingAnswer(midThink), { excluded: true, reason: 'no_final_reply' });

  // 5. Normal completed turn is NOT excluded
  const normalTurn = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fix' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: '已完成修复并通过测试。' }] } }
  ];
  assert.deepEqual(isTurnIncompleteOrAwaitingAnswer(normalTurn), { excluded: false, reason: null });

  // 6. buildTurnDistillCheckpoints with excludeIncompletePreviousTurn skips interrupted previous turn
  const withNewTurn = [
    ...midTool,
    { seq: 4, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] } }
  ];
  assert.deepEqual(
    buildTurnDistillCheckpoints(withNewTurn, { excludeIncompletePreviousTurn: true }),
    [],
    'interrupted previous turn must be skipped when excludeIncompletePreviousTurn is enabled'
  );

  // 7. New-turn Step 1 (before new user message lands on surface): includeLastTurn=true
  // distills a cleanly completed Turn N immediately, while still skipping an interrupted Turn N.
  const cleanBigTurn = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(3000) }, { type: 'text', text: '已完成检查。' }] } }
  ];
  const step1Clean = buildTurnDistillCheckpoints(cleanBigTurn, { includeLastTurn: true, excludeIncompletePreviousTurn: true });
  assert.equal(step1Clean.length, 1, 'clean previous turn must be distilled on Step 1 of the new turn');
  assert.equal(step1Clean[0].round, 1);

  const step1Interrupted = buildTurnDistillCheckpoints(midTool, { includeLastTurn: true, excludeIncompletePreviousTurn: true });
  assert.deepEqual(step1Interrupted, [], 'interrupted previous turn must still be skipped on Step 1 of the new turn');
});

test('distill [16]: background task and subagent/teammate status updates are detected and never trigger turn distillation', async () => {
  const { isBackgroundJobStatusMessage } = await import('../lib/core/projection.js');
  const { isTurnTriggeredByBackgroundJob } = await import('../lib/core/distill-projection.js');

  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'job done' }] }), true);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'background-task' }, content: [{ type: 'text', text: 'running' }] }), true);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'subagent' }, content: [{ type: 'text', text: 'subagent finished' }] }), true);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'teammate' }, content: [{ type: 'text', text: 'teammate reply' }] }), true);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'agent update' }] }), true);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }), false);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'ctx' }] }), false);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'ptc-mode' }, content: [{ type: 'text', text: 'ptc' }] }), false);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'oswyn-nudge' }, content: [{ type: 'text', text: 'nudge' }] }), false);
  assert.equal(isBackgroundJobStatusMessage({ role: 'user', source: { kind: 'oswyn-compaction' }, content: [{ type: 'text', text: 'compact' }] }), false);

  const bgTurn = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'start build' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'started' }] } },
    { seq: 3, type: 'user/message', message: { role: 'user', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'build running' }] } },
    { seq: 4, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'noted' }] } }
  ];
  assert.equal(isTurnTriggeredByBackgroundJob(bgTurn), true, 'turn woken by tool-jobs notice must be detected');

  const subagentTurn = [
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'delegate task' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'delegated' }] } },
    { seq: 3, type: 'user/message', message: { role: 'user', source: { kind: 'subagent' }, content: [{ type: 'text', text: 'subagent report' }] } },
    { seq: 4, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'received' }] } }
  ];
  assert.equal(isTurnTriggeredByBackgroundJob(subagentTurn), true, 'turn woken by subagent return must be detected');

  const normalTurn = [
    { seq: 5, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next step' }] } },
    { seq: 6, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'done.' }] } }
  ];
  assert.equal(isTurnTriggeredByBackgroundJob(normalTurn), false, 'normal organic user turn must not be flagged as background job');
});

test('distill [17]: turn distillation NEVER replaces preamble or mid-turn system/developer messages', async () => {
  const { buildTurnDistillCheckpoints } = await import('../lib/core/distill-projection.js');
  const pairsWithMidSystem = [
    { seq: 0, type: 'system/message', message: { role: 'system', content: 'preamble system prompt' } },
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 1' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(2000) }, { type: 'text', text: 'part 1' }] } },
    { seq: 3, type: 'system/message', message: { role: 'system', content: 'mid-turn system prompt update' } },
    { seq: 4, type: 'developer/message', message: { role: 'developer', content: 'mid-turn developer prompt' } },
    { seq: 5, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(2000) }, { type: 'text', text: 'part 2' }] } },
    { seq: 6, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 2' }] } }
  ];

  const cps = buildTurnDistillCheckpoints(pairsWithMidSystem);
  assert.equal(cps.length, 2, 'should split into 2 segments around mid-turn system/developer nodes');
  for (const cp of cps) {
    assert.equal(cp.shadowedSeqs.includes(0), false, 'preamble system prompt must never be shadowed');
    assert.equal(cp.shadowedSeqs.includes(3), false, 'mid-turn system prompt must never be shadowed');
    assert.equal(cp.shadowedSeqs.includes(4), false, 'mid-turn developer prompt must never be shadowed');
    assert.ok(!(cp.startSeq <= 3 && cp.endSeq >= 3), 'replace range must not span across seq 3');
    assert.ok(!(cp.startSeq <= 4 && cp.endSeq >= 4), 'replace range must not span across seq 4');
  }
});

test('distill [18]: interrupted turn without a subsequent completed turn is protected, while older interrupted turns fold once a later turn completes', async () => {
  const { buildTurnDistillCheckpoints } = await import('../lib/core/distill-projection.js');

  // Case 1: Turn 1 interrupted mid-tool, Turn 2 is the live "continue" turn (not completed yet)
  // -> Turn 1 MUST stay intact so the continuation has full tool context.
  const liveContinuePairs = [
    { seq: 0, type: 'system/message', message: { role: 'system', content: 'sys' } },
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do task A' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(3000) }, { type: 'tool-call', callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] } },
    { seq: 3, type: 'tool/result', message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'important intermediate output '.repeat(100) }] } },
    { seq: 4, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } }
  ];
  assert.deepEqual(
    buildTurnDistillCheckpoints(liveContinuePairs),
    [],
    'immediately preceding interrupted turn must remain intact while continuation has not completed'
  );

  // Case 2: Turn 2 ("继续") has now completed cleanly with a final answer, and Turn 3 started
  // -> BOTH Turn 1 (folded to 1-line interrupted note, keeping user prompt) AND Turn 2 are distilled!
  const afterContinuationFinished = [
    ...liveContinuePairs,
    { seq: 5, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(3000) }, { type: 'text', text: 'Finished both A and B.' }] } },
    { seq: 6, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next question' }] } }
  ];
  const cps = buildTurnDistillCheckpoints(afterContinuationFinished);
  assert.equal(cps.length, 2, 'both older interrupted Turn 1 and completed Turn 2 should be compressed');
  assert.equal(cps[0].round, 1);
  assert.match(cps[0].text, /本轮未完成即中断，后续轮次已继续/);
  assert.deepEqual(cps[0].shadowedSeqs, [2, 3], 'user prompt seq 1 stays untouched while tool/thinking seqs 2..3 fold');
  assert.equal(cps[1].round, 2);
  assert.match(cps[1].text, /Finished both A and B\./);

  // Case 3: Turn-close with includeLastTurn=true when Turn 2 just finished cleanly -> also folds Turn 1 + Turn 2
  const turnCloseCps = buildTurnDistillCheckpoints(afterContinuationFinished.slice(0, 6), {
    includeLastTurn: true,
    excludeIncompletePreviousTurn: true
  });
  assert.equal(turnCloseCps.length, 2);
  assert.equal(turnCloseCps[0].round, 1);
  assert.equal(turnCloseCps[1].round, 2);
});

test('distill [19]: fully superseded or empty mid-turn system/message nodes are folded into the turn checkpoint without fragmenting the turn', async () => {
  const { buildTurnDistillCheckpoints, findSupersededMidTurnSystemSeqs } = await import('../lib/core/distill-projection.js');
  const { MockSession } = await import('./fixtures/mock-session.js');
  const { collectSurfaceMessages, appendCheckpointReplace } = await import('../lib/session/surface.js');

  const session = new MockSession([]);
  // Node 0: preamble system prompt (must never be superseded/shadowed)
  session.seed('system/message', {
    message: {
      role: 'system',
      content: [
        { type: 'text', text: 'The following instructions apply only while plan mode is active.' },
        { type: 'text', text: '## Writing code for run_code (v0)' }
      ]
    }
  }, { surfaceOp: 'append' });

  // Turn 1: contains a mid-turn system replacement for tools:sdk + an empty mid-turn system node
  session.seed('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 1' }] }, { surfaceOp: 'append' });
  session.seed('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(1500) }, { type: 'text', text: 'step 1' }] }
  }, { surfaceOp: 'append' });
  const oldToolsSdk = session.seed('system/message', {
    message: {
      role: 'system',
      content: [
        { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
        { type: 'text', text: '## Writing code for run_code (v1) ' + 'X'.repeat(3000) }
      ]
    }
  }, { surfaceOp: 'append' });
  const emptyMidSys = session.seed('system/message', {
    message: { role: 'system', content: [] }
  }, { surfaceOp: 'append' });
  session.seed('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(1500) }, { type: 'text', text: 'Turn 1 final answer.' }] }
  }, { surfaceOp: 'append' });

  // Turn 2: supersedes tools:sdk with v2, and also adds a standalone Plan mode notice
  session.seed('user/message', { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 2' }] }, { surfaceOp: 'append' });
  const newToolsSdk = session.seed('system/message', {
    message: {
      role: 'system',
      content: [
        { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
        { type: 'text', text: '## Writing code for run_code (v2)' }
      ]
    }
  }, { surfaceOp: 'append' });
  const planInactive = session.seed('system/message', {
    message: {
      role: 'system',
      content: [{ type: 'text', text: 'Plan mode is inactive. The plan-mode instructions no longer apply.' }]
    }
  }, { surfaceOp: 'append' });

  const surfacePairs = collectSurfaceMessages(session);
  const superseded = findSupersededMidTurnSystemSeqs(surfacePairs);
  assert.equal(superseded.has(0), false, 'node 0 preamble must never be marked superseded');
  assert.equal(superseded.has(oldToolsSdk.seq), true, 'older tools:sdk replacement must be marked superseded');
  assert.equal(superseded.has(newToolsSdk.seq), false, 'latest tools:sdk replacement must NOT be superseded');
  assert.equal(superseded.has(planInactive.seq), false, 'unique standalone system notice must NOT be superseded');

  const cps = buildTurnDistillCheckpoints(surfacePairs);
  assert.equal(cps.length, 1, 'Turn 1 must collapse into ONE checkpoint instead of splitting around superseded system nodes');
  assert.equal(cps[0].round, 1);
  assert.equal(cps[0].shadowedSeqs.includes(oldToolsSdk.seq), true, 'superseded mid-turn system/message must be absorbed');
  assert.equal(cps[0].shadowedSeqs.includes(0), false, 'node 0 preamble must never be shadowed');

  // Verify stock kernel accepts replacing the range including the superseded non-node-0 system/message
  const res = appendCheckpointReplace(session, cps[0].startSeq, cps[0].endSeq, cps[0].text, {
    shadowedSeqs: cps[0].shadowedSeqs
  });
  assert.equal(res.ok, true, 'stock kernel must accept checkpoint replace absorbing non-node-0 system/message');

  // Verify idempotence on second pass
  assert.deepEqual(buildTurnDistillCheckpoints(collectSurfaceMessages(session)), []);
  // Verify latest tools:sdk and planInactive survive on derived surface
  const derivedTexts = session.deriveMessages().flatMap((m) => Array.isArray(m.content) ? m.content.map((b) => b.text || '') : [String(m.content || '')]);
  assert.ok(derivedTexts.some((t) => t.includes('run_code (v2)')), 'latest tools:sdk must remain on surface');
  assert.ok(derivedTexts.some((t) => t.includes('Plan mode is inactive')), 'standalone system notice must remain on surface');
  assert.equal(derivedTexts.some((t) => t.includes('run_code (v1)')), false, 'superseded tools:sdk v1 must be gone from surface');
  assert.ok(Number.isInteger(emptyMidSys.seq));
});

test('distill [20]: partially superseded mid-turn system/message is preserved, while previously split checkpoints merge once superseded', async () => {
  const { buildTurnDistillCheckpoints, findSupersededMidTurnSystemSeqs } = await import('../lib/core/distill-projection.js');

  // Case A: seq 3 has BOTH superseded tools:sdk AND still-active Agent Teams -> must be preserved!
  const partialPairs = [
    { seq: 0, type: 'system/message', message: { role: 'system', content: [{ type: 'text', text: 'preamble' }] } },
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't1' }] } },
    { seq: 2, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(2000) }, { type: 'text', text: 'a1' }] } },
    {
      seq: 3,
      type: 'system/message',
      message: {
        role: 'system',
        content: [
          { type: 'text', text: 'Agent Teams is available.' },
          { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
          { type: 'text', text: 'old tools:sdk ' + 'X'.repeat(2000) }
        ]
      }
    },
    { seq: 4, type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(2000) }, { type: 'text', text: 'a2' }] } },
    { seq: 5, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't2' }] } },
    {
      seq: 6,
      type: 'system/message',
      message: {
        role: 'system',
        content: [
          { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
          { type: 'text', text: 'new tools:sdk' }
        ]
      }
    }
  ];
  assert.equal(findSupersededMidTurnSystemSeqs(partialPairs).has(3), false, 'partially superseded node must NOT be marked superseded');
  const partialCps = buildTurnDistillCheckpoints(partialPairs);
  assert.equal(partialCps.length, 2, 'must preserve partially superseded mid-turn system/message');
  assert.equal(partialCps.some((cp) => cp.shadowedSeqs.includes(3)), false);

  // Case B: Turn 1 was previously split into [checkpoint_A, sys_3, checkpoint_B]; now Turn 2 supersedes sys_3 -> merges into 1 checkpoint!
  const splitThenSuperseded = [
    { seq: 0, type: 'system/message', message: { role: 'system', content: [{ type: 'text', text: 'preamble' }] } },
    { seq: 1, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't1' }] } },
    { seq: 2, type: 'user/message', message: { role: 'user', source: { kind: 'oswyn-compaction' }, content: [{ type: 'text', text: '[oswyn 轮次蒸馏 · 第 1 轮]\npart 1' }] } },
    {
      seq: 3,
      type: 'system/message',
      message: {
        role: 'system',
        content: [
          { type: 'text', text: 'The following replaces the earlier instructions from skill-control:filtered.' },
          { type: 'text', text: 'old skills ' + 'S'.repeat(500) }
        ]
      }
    },
    { seq: 4, type: 'user/message', message: { role: 'user', source: { kind: 'oswyn-compaction' }, content: [{ type: 'text', text: '[oswyn 轮次蒸馏 · 第 1 轮]\nfinal answer' }] } },
    { seq: 5, type: 'user/message', message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 't2' }] } },
    {
      seq: 6,
      type: 'system/message',
      message: {
        role: 'system',
        content: [
          { type: 'text', text: 'The following replaces the earlier instructions from skill-control:filtered.' },
          { type: 'text', text: 'new skills' }
        ]
      }
    }
  ];
  const mergedCps = buildTurnDistillCheckpoints(splitThenSuperseded);
  assert.equal(mergedCps.length, 1, 'previously split checkpoints + newly superseded system node must merge into 1 checkpoint');
  assert.deepEqual(mergedCps[0].shadowedSeqs, [2, 3, 4]);
  assert.equal(mergedCps[0].text, '[oswyn 轮次蒸馏 · 第 1 轮]\nfinal answer');
});

test('measureRedundantSystemPrompt ignores empty system nodes and counts stacked mid-turn system tokens', () => {
  const single = measureRedundantSystemPrompt([
    { seq: 0, type: 'system/message', message: { role: 'system', content: [{ type: 'text', text: 'A'.repeat(29000) }] } },
    { seq: 1, type: 'system/message', message: { role: 'system', content: [] } }
  ]);
  assert.equal(single.count, 1);
  assert.equal(single.extraTokens, 0);

  const stacked = measureRedundantSystemPrompt([
    { seq: 0, type: 'system/message', message: { role: 'system', content: [{ type: 'text', text: 'A'.repeat(29000) }] } },
    { seq: 5, type: 'system/message', message: { role: 'system', content: [{ type: 'text', text: 'B'.repeat(29000) }] } },
    { seq: 9, type: 'system/message', message: { role: 'system', content: [{ type: 'text', text: 'C'.repeat(29000) }] } }
  ]);
  assert.equal(stacked.count, 3);
  assert.equal(stacked.headChars, 29000);
  assert.equal(stacked.extraChars, 58000);
  assert.equal(stacked.extraTokens, 20000);
});

test('agent/pre-step sets startsRequestSeries: true to consolidate bloated stacked system messages, and omits it when only 1 system node exists', async () => {
  let preStepHandler = null;
  const ctx = {
    on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; return () => {}; },
    effect(fn) { return fn?.(); },
    systemPrompt: { section() { return () => {}; } },
    sessions: { registerMessageProjection() { return () => {}; } },
    tools: { register() { return () => {}; } },
    commands: { register() { return () => {}; } },
    logger: { info() {}, warn() {}, debug() {} }
  };
  applyOswyn(ctx, { enabled: true, postCacheDistillEnabled: true, adaptiveNudgeEnabled: false, nudgeEnabled: false });
  assert.ok(preStepHandler, 'registered agent/pre-step');

  // 1) Bloated stacked system messages (extraTokens >= 8000) -> startsRequestSeries: true
  const bloatedEvents = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'H'.repeat(30000) }] } } },
    { seq: 1, type: 'user/message', data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
    { seq: 2, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'S'.repeat(30000) }] } } }
  ];
  const bloatedSession = {
    id: 's_sys_consolidate_bloated',
    turn: 2,
    surface: { nodes: [0, 1, 2] },
    eventAt(seq) { return bloatedEvents.find((e) => e.seq === seq); },
    snapshotEvents() { return bloatedEvents; },
    deriveMessages() { return bloatedEvents.map((e) => e.data.message); },
    append() {}
  };
  const res1 = await preStepHandler(
    { agent: { session: bloatedSession }, turn: 2, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }] })
  );
  assert.equal(res1.startsRequestSeries, true, 'requests native kernel consolidation when redundant system tokens >= 8K');

  // 2) Single system message -> does NOT set startsRequestSeries (protects KV cache)
  const cleanEvents = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'H'.repeat(30000) }] } } },
    { seq: 1, type: 'user/message', data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } }
  ];
  const cleanSession = {
    id: 's_sys_consolidate_clean',
    turn: 2,
    surface: { nodes: [0, 1] },
    eventAt(seq) { return cleanEvents.find((e) => e.seq === seq); },
    snapshotEvents() { return cleanEvents; },
    deriveMessages() { return cleanEvents.map((e) => e.data.message); },
    append() {}
  };
  const res2 = await preStepHandler(
    { agent: { session: cleanSession }, turn: 2, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }] })
  );
  assert.equal(res2.startsRequestSeries, undefined, 'does not reset series when only one system message exists');
});

test('buildSystemConsolidationPlan merges stacked section-based system prompts and deduplicates repeated sections', () => {
  const pairs = [
    {
      seq: 10,
      type: 'system/message',
      message: {
        role: 'system',
        source: {
          kind: 'system-prompt',
          reset: true,
          sections: [
            { name: 'core:base', order: 100, state: 'active', contentIndex: 0 },
            { name: 'tools:sdk', order: 200, state: 'active', contentIndex: 1 },
            { name: 'old:removed', order: 300, state: 'active', contentIndex: 2 }
          ]
        },
        content: [
          { type: 'text', text: 'BASE_PROMPT' },
          { type: 'text', text: 'SDK_V1_' + 'x'.repeat(30000) },
          { type: 'text', text: 'TO_BE_REMOVED' }
        ]
      }
    },
    {
      seq: 20,
      type: 'system/message',
      message: {
        role: 'system',
        source: {
          kind: 'system-prompt',
          sections: [
            { name: 'tools:sdk', order: 200, state: 'active', contentIndex: 1, noticeIndex: [0] },
            { name: 'old:removed', order: 300, state: 'removed' },
            { name: 'oswyn:protocol', order: 2500, state: 'active', contentIndex: 2 }
          ]
        },
        content: [
          { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
          { type: 'text', text: 'SDK_V2_' + 'y'.repeat(30000) },
          { type: 'text', text: 'OSWYN_PROTO' }
        ]
      }
    },
    {
      seq: 30,
      type: 'system/message',
      message: {
        role: 'system',
        source: {
          kind: 'system-prompt',
          sections: [
            { name: 'tools:sdk', order: 200, state: 'active', contentIndex: 1, noticeIndex: [0] }
          ]
        },
        content: [
          { type: 'text', text: 'The following replaces the earlier instructions from tools:sdk.' },
          { type: 'text', text: 'SDK_V3_' + 'z'.repeat(30000) }
        ]
      }
    }
  ];

  const plan = buildSystemConsolidationPlan(pairs);
  assert.ok(plan, 'produces consolidation plan');
  assert.equal(plan.headSeq, 10);
  assert.deepEqual(plan.emptySeqs, [20, 30]);
  assert.equal(plan.mergedMessage.source.kind, 'system-prompt');
  assert.equal(plan.mergedMessage.source.reset, true);
  assert.deepEqual(
    plan.mergedMessage.source.sections.map((s) => s.name),
    ['core:base', 'tools:sdk', 'oswyn:protocol']
  );
  assert.equal(plan.mergedMessage.content.length, 3);
  assert.equal(plan.mergedMessage.content[0].text, 'BASE_PROMPT');
  assert.ok(plan.mergedMessage.content[1].text.startsWith('SDK_V3_'), 'keeps latest version of tools:sdk');
  assert.equal(plan.mergedMessage.content[2].text, 'OSWYN_PROTO');
  assert.ok(plan.savedTokens > 15000, 'reclaims duplicated tools:sdk tokens');
});

test('agent/pre-step and executeTurnDistillNow consolidate stacked system/message nodes in-place', async () => {
  let preStepHandler = null;
  const ctx = {
    on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; return () => {}; },
    effect(fn) { return fn?.(); },
    systemPrompt: { section() { return () => {}; } },
    sessions: { registerMessageProjection() { return () => {}; } },
    tools: { register() { return () => {}; } },
    commands: { register() { return () => {}; } },
    logger: { info() {}, warn() {}, debug() {} }
  };
  applyOswyn(ctx, { enabled: true, postCacheDistillEnabled: true, adaptiveNudgeEnabled: false, nudgeEnabled: false });

  const makeSession = (id) => {
    // Realistic DSH v4 log: system/message is only legal inside an open
    // step/start ... step/end span, so the fixture opens turn 2 / step 1 first.
    const events = [
      { seq: 0, type: 'turn/start', data: { turn: 2 } },
      { seq: 1, type: 'step/start', data: { turn: 2, step: 1 } },
      {
        seq: 2,
        type: 'system/message',
        data: {
          message: {
            role: 'system',
            source: { kind: 'system-prompt', reset: true, sections: [{ name: 'tools:sdk', order: 200, state: 'active', contentIndex: 0 }] },
            content: [{ type: 'text', text: 'SDK_OLD_' + 'a'.repeat(30000) }]
          }
        }
      },
      {
        seq: 3,
        type: 'user/message',
        data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } }
      },
      {
        seq: 4,
        type: 'system/message',
        data: {
          message: {
            role: 'system',
            source: { kind: 'system-prompt', sections: [{ name: 'tools:sdk', order: 200, state: 'active', contentIndex: 0 }] },
            content: [{ type: 'text', text: 'SDK_NEW_' + 'b'.repeat(30000) }]
          }
        }
      }
    ];
    const nodes = [2, 3, 4];
    return {
      id,
      turn: 2,
      step: 1,
      get seq() { return events.length; },
      surface: { nodes },
      eventAt(seq) { return events.find((e) => e.seq === seq); },
      snapshotEvents() { return events; },
      deriveMessages() { return nodes.map((s) => events.find((e) => e.seq === s)?.data?.message).filter(Boolean); },
      append(type, data, opts = {}) {
        const seq = events.length;
        const ev = { seq, type, data, ...opts };
        events.push(ev);
        if (opts.surfaceOp?.op === 'replace') {
          const idx = nodes.indexOf(opts.surfaceOp.startSeq);
          if (idx >= 0) nodes.splice(idx, 1, seq);
        } else {
          nodes.push(seq);
        }
        return ev;
      }
    };
  };

  // 1) agent/pre-step consolidates in-place when extraTokens >= 8000
  const s1 = makeSession('s_sys_inplace_prestep');
  await preStepHandler(
    { agent: { session: s1 }, turn: 2, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }] })
  );
  const sysEvents1 = s1.snapshotEvents().filter((e) => e.type === 'system/message' && e.surfaceOp?.op === 'replace');
  assert.equal(sysEvents1.length, 2, 'rewrote head system node and emptied trailing system node');
  for (const ev of sysEvents1) {
    assert.equal(typeof ev.data?.message?.id, 'string', 'format v4 requires non-empty string id on system/message');
    assert.ok(ev.data.message.id.trim().length > 0, 'format v4 system/message id must be non-empty');
  }
  const afterMsgs1 = s1.deriveMessages().filter((m) => m.role === 'system' && m.content.length > 0);
  assert.equal(afterMsgs1.length, 1, 'only 1 non-empty system message remains on surface');
  assert.ok(afterMsgs1[0].content[0].text.startsWith('SDK_NEW_'), 'head node holds latest section content');

  // 2) executeTurnDistillNow (/oswyn-distill) also consolidates stacked system nodes even when 0 turn checkpoints are pending
  const s2 = makeSession('s_sys_inplace_manual');
  const manualRes = executeTurnDistillNow(s2, {}, { manual: true, includeLastTurn: true });
  assert.equal(manualRes.ok, true);
  assert.equal(manualRes.applied, true);
  assert.equal(manualRes.systemConsolidated, true);
  assert.ok(manualRes.surplusTokens > 8000, 'reports saved system tokens');
  const afterMsgs2 = s2.deriveMessages().filter((m) => m.role === 'system' && m.content.length > 0);
  assert.equal(afterMsgs2.length, 1);
  assert.ok(afterMsgs2[0].content[0].text.startsWith('SDK_NEW_'));
});

test('organic user turn with a mid-turn tool-jobs notice is NOT skipped as background_job_update on turn close', async () => {
  let preStepHandler = null;
  let turnStoppingHandler = null;
  const ctx = {
    on(ev, fn) {
      if (ev === 'agent/pre-step') preStepHandler = fn;
      if (ev === 'agent/turn-stopping') turnStoppingHandler = fn;
      return () => {};
    },
    effect(fn) { return fn?.(); },
    systemPrompt: { section() { return () => {}; } },
    sessions: { registerMessageProjection() { return () => {}; } },
    tools: { register() { return () => {}; } },
    commands: { register() { return () => {}; } },
    logger: { info() {}, warn() {}, debug() {} }
  };
  applyOswyn(ctx, {
    enabled: true,
    postCacheDistillEnabled: true,
    triggerVolumeEnabled: true,
    triggerVolumeTokens: 1000,
    triggerFloorTokens: 500,
    adaptiveNudgeEnabled: false,
    nudgeEnabled: false
  });
  assert.ok(preStepHandler && turnStoppingHandler);

  const events = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } }
  ];
  const nodes = [0];
  const session = {
    id: 's_organic_mid_bg_job',
    turn: 1,
    step: 1,
    surface: { nodes },
    eventAt(seq) { return events.find((e) => e.seq === seq); },
    snapshotEvents() { return events; },
    deriveMessages() { return nodes.map((s) => events.find((e) => e.seq === s)?.data?.message).filter(Boolean); },
    append(type, data, opts = {}) {
      const seq = events.length;
      const ev = { seq, type, data, ...opts };
      events.push(ev);
      if (opts.surfaceOp?.op === 'replace') {
        const sIdx = nodes.indexOf(opts.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(opts.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) nodes.splice(sIdx, eIdx - sIdx + 1, seq);
      } else {
        nodes.push(seq);
      }
      return ev;
    }
  };

  // Step 1 of Turn 1: organic user prompt
  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fix issue #2' }] };
  await preStepHandler(
    { agent: { session }, turn: 1, step: 1 },
    async () => ({ kind: 'continue', messages: [userMsg] })
  );
  session.append('user/message', { turn: 1, step: 1, message: userMsg });
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'T'.repeat(30000) }, { type: 'text', text: 'running bash' }] }
  });

  // Step 2 of Turn 1: mid-turn background bash completion notice
  const bgNotice = { role: 'user', source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job bash-1 exited 0' }] };
  await preStepHandler(
    { agent: { session }, turn: 1, step: 2 },
    async () => ({ kind: 'continue', messages: [bgNotice] })
  );
  session.append('user/message', { turn: 1, step: 2, message: bgNotice });
  session.append('assistant/message', {
    turn: 1,
    step: 2,
    message: { role: 'assistant', content: [{ type: 'text', text: 'All done and verified.' }] }
  });

  // Turn 1 closes cleanly -> must distill (NOT skipped as background_job_update)
  await turnStoppingHandler.call({ session }, { turn: 1 });
  const compactions = events.filter((e) => e.type === 'user/message' && (e.data?.source?.kind === 'oswyn-compaction' || e.data?.message?.source?.kind === 'oswyn-compaction'));
  assert.equal(compactions.length, 1, 'organic turn with mid-turn tool-jobs notice must still distill on turn close');
});

test('buildSystemConsolidationPlan with latestSystemMessage abandons stale/removed sections completely', () => {
  const latestSystemMessage = buildSystemMessageFromAssembly({
    sections: [
      { name: 'tools:sdk', order: 5000, text: 'NEW_SDK_22K' },
      { name: 'core:base', order: 100, text: 'CORE_BASE' },
      { name: 'computer-use:dsh-cua', order: 3000, text: 'DISABLED_CUA', enabled: false },
      { name: 'empty:sec', order: 4000, text: '   ' }
    ]
  });
  assert.ok(latestSystemMessage);
  assert.deepEqual(latestSystemMessage.source.sections.map((s) => s.name), ['core:base', 'tools:sdk']);
  assert.equal(latestSystemMessage.source.reset, true);

  // Single outdated Node 0 carrying old 17K CUA + 99K SDK
  const singleOldPairs = [
    {
      seq: 10,
      type: 'system/message',
      message: {
        role: 'system',
        content: [
          { type: 'text', text: 'CORE_BASE' },
          { type: 'text', text: 'C'.repeat(17000) },
          { type: 'text', text: 'S'.repeat(99000) }
        ],
        source: {
          kind: 'system-prompt',
          reset: true,
          sections: [
            { name: 'core:base', order: 100, state: 'active', contentIndex: 0 },
            { name: 'computer-use:dsh-cua', order: 3000, state: 'active', contentIndex: 1 },
            { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 2 }
          ]
        }
      }
    }
  ];

  // On turn distill (forceLatest: true), replaces Node 0 with latestSystemMessage and drops CUA
  const plan = buildSystemConsolidationPlan(singleOldPairs, { latestSystemMessage, forceLatest: true });
  assert.ok(plan);
  assert.equal(plan.headSeq, 10);
  assert.deepEqual(plan.emptySeqs, []);
  assert.deepEqual(plan.mergedMessage.source.sections.map((s) => s.name), ['core:base', 'tools:sdk']);
  assert.ok(plan.afterChars < 100);
  assert.ok(plan.savedTokens > 30000);

  // Already on latestSystemMessage -> no-op (preserves KV cache)
  const alreadyLatest = [{ seq: 10, type: 'system/message', message: latestSystemMessage }];
  assert.equal(buildSystemConsolidationPlan(alreadyLatest, { latestSystemMessage, forceLatest: true }), null);
});

test('system-prompt/assemble observer feeds latest system prompt into turn distillation', async () => {
  const { apply, executeTurnDistillNow } = await import('../lib/index.js');
  let assembleHandler = null;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn) { return fn(); },
    systemPrompt: { section() { return () => {}; } },
    on(event, fn) {
      if (event === 'system-prompt/assemble') assembleHandler = fn;
      return () => {};
    }
  };
  apply(ctx, { enabled: true });
  assert.ok(assembleHandler, 'system-prompt/assemble observer must be registered');

  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    {
      seq: 2,
      type: 'system/message',
      data: {
        message: {
          role: 'system',
          content: [
            { type: 'text', text: 'BASE' },
            { type: 'text', text: 'OLD_CUA_' + 'X'.repeat(17000) },
            { type: 'text', text: 'OLD_SDK_' + 'Y'.repeat(80000) }
          ],
          source: {
            kind: 'system-prompt',
            reset: true,
            sections: [
              { name: 'base', order: 100, state: 'active', contentIndex: 0 },
              { name: 'computer-use:dsh-cua', order: 3000, state: 'active', contentIndex: 1 },
              { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 2 }
            ]
          }
        }
      }
    },
    {
      seq: 3,
      type: 'user/message',
      data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }
    },
    {
      seq: 4,
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }
    }
  ];
  const nodes = [2, 3, 4];
  const session = {
    id: 'test-latest-sys-session',
    turn: 1,
    step: 1,
    get seq() { return events.length; },
    surface: { nodes },
    eventAt(seq) { return events.find((e) => e.seq === seq); },
    snapshotEvents() { return events; },
    deriveMessages() { return nodes.map((s) => events.find((e) => e.seq === s)?.data?.message).filter(Boolean); },
    append(type, data, opts = {}) {
      const seq = events.length;
      const ev = { seq, type, data, ...opts };
      events.push(ev);
      if (opts.surfaceOp?.op === 'replace') {
        const sIdx = nodes.indexOf(opts.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(opts.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) nodes.splice(sIdx, eIdx - sIdx + 1, seq);
      } else {
        nodes.push(seq);
      }
      return ev;
    }
  };

  // Simulate live DSH system-prompt/assemble where CUA is disabled and SDK is compact
  await assembleHandler(null, { session }, async () => ({
    sections: [
      { name: 'base', order: 100, text: 'BASE' },
      { name: 'tools:sdk', order: 5000, text: 'NEW_COMPACT_SDK' }
    ]
  }));

  const res = executeTurnDistillNow(session, {}, { manual: true, includeLastTurn: true });
  assert.equal(res.systemConsolidated, true);
  const sysNodes = session.deriveMessages().filter((m) => m.role === 'system' && m.content.length > 0);
  assert.equal(sysNodes.length, 1);
  assert.deepEqual(
    sysNodes[0].source.sections.map((s) => s.name),
    ['base', 'tools:sdk']
  );
  assert.equal(sysNodes[0].source.reset, true);
  assert.ok(typeof sysNodes[0].id === 'string' && sysNodes[0].id.length > 0);
});

test('agent/request completes system prompt consolidation inside open step/start when agent/pre-step ran before step/start', async () => {
  let assembleHandler = null;
  let preStepHandler = null;
  let requestHandler = null;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn) { return fn(); },
    systemPrompt: { section() { return () => {}; } },
    on(event, fn) {
      if (event === 'system-prompt/assemble') assembleHandler = fn;
      if (event === 'agent/pre-step') preStepHandler = fn;
      if (event === 'agent/request') requestHandler = fn;
      return () => {};
    }
  };
  applyOswyn(ctx, { enabled: true, postCacheDistillEnabled: true, adaptiveNudgeEnabled: false, nudgeEnabled: false });
  assert.ok(assembleHandler && preStepHandler && requestHandler, 'must register assemble, pre-step, and request hooks');

  // Realistic DSH v4 log: prior step 1 already ended with step/end, so NO step is open during agent/pre-step!
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 2 } },
    { seq: 1, type: 'step/start', data: { turn: 2, step: 1 } },
    {
      seq: 2,
      type: 'system/message',
      data: {
        message: {
          role: 'system',
          content: [
            { type: 'text', text: 'BASE' },
            { type: 'text', text: 'OLD_CUA_' + 'X'.repeat(17000) },
            { type: 'text', text: 'OLD_SDK_' + 'Y'.repeat(30000) }
          ],
          source: {
            kind: 'system-prompt',
            reset: true,
            sections: [
              { name: 'base', order: 100, state: 'active', contentIndex: 0 },
              { name: 'computer-use:dsh-cua', order: 3000, state: 'active', contentIndex: 1 },
              { name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 2 }
            ]
          }
        }
      }
    },
    { seq: 3, type: 'user/message', data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } } },
    {
      seq: 4,
      type: 'system/message',
      data: {
        message: {
          role: 'system',
          content: [{ type: 'text', text: 'STACKED_SDK_' + 'Z'.repeat(30000) }],
          source: { kind: 'system-prompt', sections: [{ name: 'tools:sdk', order: 5000, state: 'active', contentIndex: 0 }] }
        }
      }
    },
    { seq: 5, type: 'step/end', data: { turn: 2, step: 1 } }
  ];
  const nodes = [2, 3, 4];
  const session = {
    id: 'test-v4-in-step-request-consolidate',
    turn: 2,
    step: 1,
    get seq() { return events.length; },
    surface: { nodes },
    eventAt(seq) { return events.find((e) => e.seq === seq); },
    snapshotEvents() { return events; },
    deriveMessages() { return nodes.map((s) => events.find((e) => e.seq === s)?.data?.message).filter(Boolean); },
    append(type, data, opts = {}) {
      const seq = events.length;
      const ev = { seq, type, data, ...opts };
      events.push(ev);
      if (opts.surfaceOp?.op === 'replace') {
        const sIdx = nodes.indexOf(opts.surfaceOp.startSeq);
        const eIdx = nodes.indexOf(opts.surfaceOp.endSeq);
        if (sIdx >= 0 && eIdx >= sIdx) nodes.splice(sIdx, eIdx - sIdx + 1, seq);
      } else if (opts.surfaceOp === 'append') {
        nodes.push(seq);
      }
      return ev;
    }
  };

  // 1) system-prompt/assemble captures latest compact prompt (CUA removed)
  await assembleHandler(null, { session }, async () => ({
    sections: [
      { name: 'base', order: 100, text: 'BASE' },
      { name: 'tools:sdk', order: 5000, text: 'COMPACT_SDK_22K' }
    ]
  }));

  // 2) agent/pre-step runs BEFORE step/start -> defers system/message replace cleanly without corrupting log
  const preRes = await preStepHandler(
    { agent: { session }, turn: 2, step: 2 },
    async () => ({ kind: 'enter', messages: [] })
  );
  assert.equal(preRes.startsRequestSeries, true);
  assert.equal(session.deriveMessages().filter((m) => m.role === 'system' && m.content.length > 0).length, 2, 'deferred while step is closed');

  // 3) Kernel appends step/start, then dispatches agent/request with `this = agent`
  session.append('step/start', { turn: 2, step: 2 });
  session.step = 2;
  const reqCfg = await requestHandler.call({ session }, { turn: 2, step: 2 }, async () => ({ provider: 'p', model: 'm' }));
  assert.deepEqual(reqCfg, { provider: 'p', model: 'm' });

  // 4) Stacked system prompts are now consolidated in-place inside step 2!
  const sysAfter = session.deriveMessages().filter((m) => m.role === 'system' && m.content.length > 0);
  assert.equal(sysAfter.length, 1, 'only 1 non-empty system/message remains after agent/request');
  assert.deepEqual(sysAfter[0].source.sections.map((s) => s.name), ['base', 'tools:sdk']);
  assert.equal(sysAfter[0].source.reset, true);
  assert.equal(sysAfter[0].content[1].text, 'COMPACT_SDK_22K');
});

test('appendCheckpointReplace includes emptied mid-turn system/message nodes from session.surface.nodes in sourceEventSeqs', async () => {
  const { appendCheckpointReplace, collectSurfaceMessages } = await import('../lib/session/surface.js');
  const { buildTurnDistillCheckpoints } = await import('../lib/core/distill-projection.js');

  const events = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'R'.repeat(3000) }, { type: 'tool-call', callId: 'c1', name: 'bash', arguments: '{}' }] } } },
    { seq: 3, type: 'tool/result', data: { message: { role: 'tool', source: { toolName: 'bash', callId: 'c1' }, content: [{ type: 'text', text: 'T'.repeat(3000) }] } } },
    // Emptied mid-turn system/message node: deriveEventMessage returns undefined for it,
    // so collectSurfaceMessages omits seq 4, yet seq 4 still sits on session.surface.nodes!
    { seq: 4, type: 'system/message', data: { message: { role: 'system', content: [] } } },
    { seq: 5, type: 'user/message', data: { id: 'm1', role: 'user', source: { kind: 'oswyn-compaction' }, content: [{ type: 'text', text: '[oswyn 双轨备忘] 已完成' }] } },
    { seq: 6, type: 'user/message', data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] } }
  ];
  const nodes = [0, 1, 2, 3, 4, 5, 6];
  const session = {
    get seq() { return events.length; },
    surface: { nodes },
    eventAt(seq) { return events.find((e) => e.seq === seq); },
    deriveEventMessage(ev) {
      if (ev.type === 'system/message' && Array.isArray(ev.data?.message?.content) && ev.data.message.content.length === 0) {
        return undefined;
      }
      return ev.type === 'user/message' ? ev.data : ev.data?.message;
    },
    append(type, data, opts = {}) {
      const sIdx = nodes.indexOf(opts.surfaceOp.startSeq);
      const eIdx = nodes.indexOf(opts.surfaceOp.endSeq);
      const shadowed = nodes.slice(sIdx, eIdx + 1);
      const src = new Set(opts.sourceEventSeqs || []);
      const missing = shadowed.filter((s) => !src.has(s));
      if (missing.length > 0) {
        throw new Error('surface replace: sourceEventSeqs must include every shadowed surface node; missing ' + missing.join(', '));
      }
      const seq = events.length;
      const ev = { seq, type, data, ...opts };
      events.push(ev);
      nodes.splice(sIdx, eIdx - sIdx + 1, seq);
      return ev;
    }
  };

  const cps = buildTurnDistillCheckpoints(collectSurfaceMessages(session));
  assert.equal(cps.length, 1);
  assert.equal(cps[0].shadowedSeqs.includes(4), false, 'collectSurfaceMessages omitted emptied system node 4');
  const res = appendCheckpointReplace(session, cps[0].startSeq, cps[0].endSeq, cps[0].text, {
    shadowedSeqs: cps[0].shadowedSeqs
  });
  assert.equal(res.ok, true, 'appendCheckpointReplace must auto-include live surface node 4 so kernel accepts replace');
  assert.deepEqual(nodes, [0, 1, 7, 6], 'entire Turn 1 work range (including emptied system node 4) collapsed to 1 checkpoint');
});
