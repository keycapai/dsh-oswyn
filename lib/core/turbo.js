/**
 * dsh-oswyn/core/turbo — OSWYN v2.5 Turbo Pipeline Coordinator.
 *
 * Implements call-first / summary-after pipelining so the harness can dispatch
 * the next tool call as soon as its arguments finish streaming, overlapping tool
 * execution with trailing `result-summary` generation.
 *
 * Key invariants:
 *   1. Default ON (`turboMode: true`): call-first only reorders generation; the
 *      R_{t-1} replacement still lands before the next request is built, so the
 *      prefix matches summary-first and the measured cost is +0.02% (26 tok/step).
 *   2. Adaptive Thinking Fallback (`turboKeepSummaryFirstWhenThinking: true`):
 *      when extended thinking (`<think>` / `reasoning_content`) is active, falls
 *      back to summary-first ordering to prevent post-reasoning summary omission.
 *   3. Safe Target Isolation: a trailing summary emitted after tool call C_t
 *      MUST target the preceding tool result R_{t-1} and NEVER the newly
 *      dispatched call C_t's own result R_t.
 *
 * Pure module: no node:fs, no ctx.
 *
 * @module dsh-oswyn/core/turbo
 */

export const TURBO_ORDER_CALL_FIRST = 'call-first';
export const TURBO_ORDER_SUMMARY_FIRST = 'summary-first';

/**
 * Deterministic canonical key for tool arguments so speculative calls can be
 * matched safely against the final `tools/execute` arguments.
 *
 * @param {any} args
 * @returns {string}
 */
export function stableArgsKey(args) {
  if (args === undefined) return 'undefined';
  if (args === null || typeof args !== 'object') return JSON.stringify(args);
  if (Array.isArray(args)) return '[' + args.map(stableArgsKey).join(',') + ']';
  const keys = Object.keys(args).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableArgsKey(args[k])).join(',') + '}';
}

/**
 * Inspect an assistant message to determine whether it actually emitted a
 * non-empty reasoning / thinking block.
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function hasNonEmptyThinking(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim().length > 0) {
    return true;
  }
  if (typeof msg.reasoning === 'string' && msg.reasoning.trim().length > 0) {
    return true;
  }
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block) continue;
      if (block.type === 'thinking' || block.type === 'reasoning') {
        const raw = block.text ?? block.thinking ?? block.reasoning;
        if (raw === undefined || (typeof raw === 'string' && raw.trim().length > 0)) {
          return true;
        }
      }
      if (block.type === 'text' && typeof block.text === 'string' && block.text.includes('<think>')) {
        return true;
      }
    }
  } else if (typeof msg.content === 'string' && msg.content.includes('<think>')) {
    return true;
  }
  return false;
}

/**
 * Determine whether extended thinking / reasoning mode is active for this step.
 *
 * When `lastAssistantMessage` is available, actual emitted reasoning/thinking
 * blocks take precedence over static model-name or session flags — so a
 * thinking-capable model that did NOT emit a thinking block on the prior step
 * (e.g. adaptive thinking, multi-tool calls, or direct non-PTC tool steps) can
 * still run in Turbo `call-first` parallel mode.
 *
 * @param {object} [opts]
 * @param {object} [opts.session]
 * @param {object} [opts.context]
 * @param {object} [opts.lastAssistantMessage]
 * @param {boolean} [opts.isThinking]
 * @returns {boolean}
 */
export function detectThinkingActive(opts = {}) {
  if (typeof opts.isThinking === 'boolean') return opts.isThinking;

  const msg = opts.lastAssistantMessage;
  if (msg && typeof msg === 'object') {
    return hasNonEmptyThinking(msg);
  }

  const ctx = opts.context;
  if (typeof ctx?.thinking === 'boolean') return ctx.thinking;
  if (typeof ctx?.reasoning === 'boolean') return ctx.reasoning;
  if (typeof ctx?.model?.thinking === 'boolean') return ctx.model.thinking;

  const session = opts.session;
  if (typeof session?.thinking === 'boolean') return session.thinking;
  if (typeof session?.header?.thinking === 'boolean') return session.header.thinking;
  if (typeof session?.header?.reasoning === 'boolean') return session.header.reasoning;

  const modelName = String(
    ctx?.model?.id || ctx?.model?.name || ctx?.model
    || session?.header?.model || session?.model || ''
  ).toLowerCase();
  if (modelName && /\b(?:reasoner|thinking|r1)\b|deepseek-r1|o1|o3|qwq/.test(modelName)) {
    return true;
  }

  return false;
}

/**
 * Resolve the effective emission ordering for the current step.
 *
 * @param {object} [cfg]
 * @param {boolean} [cfg.turboMode]
 * @param {boolean} [cfg.turboKeepSummaryFirstWhenThinking]
 * @param {boolean} [isThinking]
 * @returns {'call-first'|'summary-first'}
 */
export function resolveTurboOrdering(cfg = {}, isThinking = false) {
  if (cfg?.turboMode !== true) return TURBO_ORDER_SUMMARY_FIRST;
  const keepSummaryFirstOnThink = cfg?.turboKeepSummaryFirstWhenThinking !== false;
  if (keepSummaryFirstOnThink && isThinking) return TURBO_ORDER_SUMMARY_FIRST;
  return TURBO_ORDER_CALL_FIRST;
}

/**
 * Extract all tool-call IDs emitted by an assistant message so that any trailing
 * `result-summary` in the same message can exclude them when resolving its target
 * (guaranteeing it compresses R_{t-1}, never its own newly dispatched R_t).
 *
 * @param {object} assistantMsg
 * @returns {string[]}
 */
export function extractOwnToolCallIds(assistantMsg) {
  const ids = [];
  if (!assistantMsg || typeof assistantMsg !== 'object') return ids;
  if (Array.isArray(assistantMsg.content)) {
    for (const block of assistantMsg.content) {
      if (block && block.type === 'tool-call') {
        const cid = block.callId || block.id;
        if (typeof cid === 'string' && cid) ids.push(cid);
      }
    }
  }
  if (Array.isArray(assistantMsg.tool_calls)) {
    for (const tc of assistantMsg.tool_calls) {
      const cid = tc?.id || tc?.callId;
      if (typeof cid === 'string' && cid) ids.push(cid);
    }
  }
  return ids;
}

/**
 * Coordinates overlapped tool dispatch and trailing summary completion within a
 * session. Tracks real wall-clock overlap savings and deferred-apply counts.
 */
export class TurboStreamCoordinator {
  constructor(options = {}) {
    this.awaitSummaryBeforeNextSend = options.awaitSummaryBeforeNextSend !== false;
    this.inflight = new Map();
    this.speculativeCalls = new Map();
    this.deferredQueue = [];
    this.stats = {
      stepsCallFirst: 0,
      stepsSummaryFirst: 0,
      thinkingFallbacks: 0,
      earlyDispatches: 0,
      summaryCompletedBeforeTool: 0,
      summaryCompletedAfterTool: 0,
      deferredApplies: 0,
      overlappedMsTotal: 0,
      toolExecMsTotal: 0,
      summaryStreamMsTotal: 0,
      tailWaitMsTotal: 0,
      awaitWaitMsTotal: 0
    };
  }

  updateOptions(options = {}) {
    if (typeof options.awaitSummaryBeforeNextSend === 'boolean') {
      this.awaitSummaryBeforeNextSend = options.awaitSummaryBeforeNextSend;
    }
  }

  recordStepOrdering(ordering, isThinking = false) {
    if (ordering === TURBO_ORDER_CALL_FIRST) {
      this.stats.stepsCallFirst += 1;
    } else {
      this.stats.stepsSummaryFirst += 1;
      if (isThinking) this.stats.thinkingFallbacks += 1;
    }
  }

  /**
   * Called as soon as the tool call finishes streaming (before trailing summary
   * finishes). Immediately starts `dispatchFn()` and records timing.
   *
   * @param {string|number} stepKey
   * @param {object} params
   * @param {string[]} [params.callIds]
   * @param {Function} [params.dispatchFn]  async () => toolResult
   * @param {number} [params.nowMs]
   * @returns {Promise<any>|null}
   */
  onToolCallReady(stepKey, { callIds = [], dispatchFn = null, nowMs = Date.now() } = {}) {
    const key = String(stepKey);
    const entry = this.inflight.get(key) || {
      key,
      callIds: [],
      dispatchedAt: nowMs,
      toolDoneAt: null,
      summaryDoneAt: null,
      toolPromise: null,
      summaryPromise: null,
      summaryResolve: null,
      summaryPayload: null,
      applied: false
    };
    entry.dispatchedAt = nowMs;
    if (Array.isArray(callIds) && callIds.length > 0) {
      entry.callIds = [...new Set([...entry.callIds, ...callIds])];
    }
    if (!entry.summaryPromise) {
      entry.summaryPromise = new Promise((resolve) => {
        entry.summaryResolve = resolve;
      });
    }
    this.stats.earlyDispatches += 1;

    if (typeof dispatchFn === 'function') {
      entry.toolPromise = Promise.resolve()
        .then(() => dispatchFn())
        .then((res) => {
          entry.toolDoneAt = Date.now();
          this.stats.toolExecMsTotal += Math.max(0, entry.toolDoneAt - entry.dispatchedAt);
          return res;
        });
    }
    this.inflight.set(key, entry);
    return entry.toolPromise;
  }

  /**
   * Called when the trailing `result-summary` block finishes streaming.
   * Stores the summary payload (with `excludeCallIds` set to this step's own
   * tool calls) and resolves the summary gate.
   *
   * @param {string|number} stepKey
   * @param {object} payload  { seq, message, turn, step }
   * @param {number} [nowMs]
   */
  onSummaryComplete(stepKey, payload = {}, nowMs = Date.now()) {
    const key = String(stepKey);
    const entry = this.inflight.get(key);
    const ownCallIds = extractOwnToolCallIds(payload?.message);

    if (!entry) {
      this.deferredQueue.push({
        ...payload,
        excludeCallIds: ownCallIds,
        completedAt: nowMs
      });
      return { overlappedMs: 0, completedBeforeTool: true };
    }

    entry.summaryDoneAt = nowMs;
    entry.callIds = [...new Set([...entry.callIds, ...ownCallIds])];
    entry.summaryPayload = {
      ...payload,
      excludeCallIds: entry.callIds,
      completedAt: nowMs
    };

    const summaryMs = Math.max(0, entry.summaryDoneAt - entry.dispatchedAt);
    this.stats.summaryStreamMsTotal += summaryMs;

    const completedBeforeTool = entry.toolDoneAt === null || entry.summaryDoneAt <= entry.toolDoneAt;
    if (completedBeforeTool) {
      this.stats.summaryCompletedBeforeTool += 1;
    } else {
      this.stats.summaryCompletedAfterTool += 1;
    }

    const effectiveToolMs = entry.toolDoneAt !== null
      ? Math.max(0, entry.toolDoneAt - entry.dispatchedAt)
      : summaryMs;
    const overlappedMs = Math.min(summaryMs, effectiveToolMs);
    this.stats.overlappedMsTotal += overlappedMs;
    if (entry.toolDoneAt !== null && entry.summaryDoneAt > entry.toolDoneAt) {
      this.stats.tailWaitMsTotal += Math.max(0, entry.summaryDoneAt - entry.toolDoneAt);
    }

    if (typeof entry.summaryResolve === 'function') {
      entry.summaryResolve(entry.summaryPayload);
      entry.summaryResolve = null;
    }

    return { overlappedMs, completedBeforeTool };
  }

  /**
   * Synchronize before sending the next LLM request.
   * - If `awaitSummaryBeforeNextSend` is true (default), awaits any in-flight
   *   summary stream so R_{t-1} is compressed before the next request is built.
   * - If false (optimistic), only drains already-completed summaries and leaves
   *   still-streaming summaries deferred to the next step (recording deferredApplies).
   *
   * @param {object} [opts]
   * @param {boolean} [opts.awaitSummary]
   * @param {number} [opts.timeoutMs]
   * @returns {Promise<{ ready: Array<object>, deferredCount: number }>}
   */
  async beforeNextSend(opts = {}) {
    const shouldAwait = typeof opts.awaitSummary === 'boolean'
      ? opts.awaitSummary
      : this.awaitSummaryBeforeNextSend;
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 5000;

    const ready = this.deferredQueue.splice(0, this.deferredQueue.length);
    let deferredCount = 0;

    for (const [key, entry] of [...this.inflight.entries()]) {
      if (entry.applied) {
        this.inflight.delete(key);
        continue;
      }

      if (!entry.summaryPayload && shouldAwait && entry.summaryPromise) {
        let timer = null;
        const waitStart = Date.now();
        try {
          await Promise.race([
            entry.summaryPromise,
            new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          this.stats.awaitWaitMsTotal += Math.max(0, Date.now() - waitStart);
        }
      }

      if (entry.summaryPayload) {
        entry.applied = true;
        ready.push(entry.summaryPayload);
        this.inflight.delete(key);
      } else {
        deferredCount += 1;
        this.stats.deferredApplies += 1;
      }
    }

    return { ready, deferredCount };
  }

  /**
   * Start speculative execution of a concurrency-safe read-only tool call as
   * soon as its `tool-call` block finishes streaming mid-response (before the
   * rest of the stream — subsequent tool calls or trailing `result-summary` —
   * finishes).
   *
   * @param {string} callId
   * @param {object} params
   * @param {string|number} params.stepKey
   * @param {string} params.name
   * @param {string} params.argsKey
   * @param {Function} params.dispatchFn  async () => { isError, value?, error?, content? }
   * @param {AbortController} [params.abortController]
   * @param {number} [params.nowMs]
   * @returns {Promise<any>|null}
   */
  startSpeculativeCall(callId, { stepKey, name, argsKey, dispatchFn, abortController = null, nowMs = Date.now() } = {}) {
    const id = String(callId || '');
    if (!id || typeof dispatchFn !== 'function') return null;
    const existing = this.speculativeCalls.get(id);
    if (existing) return existing.resultPromise;

    const entry = {
      callId: id,
      stepKey: String(stepKey ?? ''),
      name: String(name || ''),
      argsKey: String(argsKey ?? ''),
      dispatchedAt: nowMs,
      doneAt: null,
      streamEndedAt: null,
      timingRecorded: false,
      consumed: false,
      settled: false,
      abortController,
      resultPromise: null
    };

    this.stats.earlyDispatches += 1;
    entry.resultPromise = Promise.resolve()
      .then(() => dispatchFn())
      .then((res) => {
        entry.doneAt = Date.now();
        entry.settled = true;
        this.stats.toolExecMsTotal += Math.max(0, entry.doneAt - entry.dispatchedAt);
        return res;
      })
      .catch((err) => {
        entry.doneAt = Date.now();
        entry.settled = true;
        this.stats.toolExecMsTotal += Math.max(0, entry.doneAt - entry.dispatchedAt);
        return {
          isError: true,
          error: err instanceof Error ? err.message : String(err),
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }]
        };
      });

    this.speculativeCalls.set(id, entry);
    return entry.resultPromise;
  }

  /**
   * Called when the assistant stream commits (`frame.type === 'end'`,
   * `outcome.kind === 'committed'`). Computes the real wall-clock overlap
   * achieved by speculative calls in this step without double-counting
   * concurrent calls.
   *
   * @param {string|number} stepKey
   * @param {number} [endMs]
   * @returns {{ overlappedMs: number, tailWaitMs: number, count: number }}
   */
  markStreamEnded(stepKey, endMs = Date.now()) {
    const key = String(stepKey ?? '');
    const group = [];
    for (const entry of this.speculativeCalls.values()) {
      if (entry.stepKey === key && !entry.timingRecorded) {
        entry.streamEndedAt = endMs;
        entry.timingRecorded = true;
        group.push(entry);
      }
    }
    if (group.length === 0) return { overlappedMs: 0, tailWaitMs: 0, count: 0 };

    let minDispatched = Infinity;
    let maxDone = 0;
    let anyStillRunning = false;
    for (const entry of group) {
      if (entry.dispatchedAt < minDispatched) minDispatched = entry.dispatchedAt;
      if (entry.doneAt === null || entry.doneAt > endMs) {
        anyStillRunning = true;
      } else if (entry.doneAt > maxDone) {
        maxDone = entry.doneAt;
      }
    }

    const streamTailMs = Math.max(0, endMs - minDispatched);
    this.stats.summaryStreamMsTotal += streamTailMs;

    let overlappedMs = 0;
    let tailWaitMs = 0;
    if (anyStillRunning) {
      overlappedMs = streamTailMs;
      this.stats.summaryCompletedBeforeTool += 1;
    } else {
      overlappedMs = Math.max(0, Math.min(maxDone, endMs) - minDispatched);
      tailWaitMs = Math.max(0, endMs - maxDone);
      this.stats.summaryCompletedAfterTool += 1;
      this.stats.tailWaitMsTotal += tailWaitMs;
    }
    this.stats.overlappedMsTotal += overlappedMs;
    return { overlappedMs, tailWaitMs, count: group.length };
  }

  /**
   * Consume a matching speculative call from the `tools/execute` waterfall.
   * If the tool name or canonical arguments do not match (e.g. modified by
   * `tools/pre-execute`), aborts and discards the speculative entry and
   * returns `null` so DSH executes the tool normally.
   *
   * @param {string} callId
   * @param {object} [expected]
   * @param {string} [expected.name]
   * @param {string} [expected.argsKey]
   * @returns {object|null}
   */
  consumeSpeculativeCall(callId, { name, argsKey } = {}) {
    const id = String(callId || '');
    if (!id) return null;
    const entry = this.speculativeCalls.get(id);
    if (!entry) return null;
    this.speculativeCalls.delete(id);

    const nameMatches = name === undefined || entry.name === String(name);
    const argsMatch = argsKey === undefined || entry.argsKey === String(argsKey);
    if (!nameMatches || !argsMatch) {
      try { entry.abortController?.abort?.(new Error('Speculative arguments mismatch')); } catch (_) {}
      return null;
    }
    entry.consumed = true;
    return entry;
  }

  /**
   * Abort and clear all speculative calls belonging to a step (e.g. on stream
   * abandonment or cancellation).
   *
   * @param {string|number} stepKey
   */
  abortStepSpeculativeCalls(stepKey) {
    const key = String(stepKey ?? '');
    for (const [id, entry] of [...this.speculativeCalls.entries()]) {
      if (entry.stepKey === key) {
        try { entry.abortController?.abort?.(new Error('Stream abandoned')); } catch (_) {}
        this.speculativeCalls.delete(id);
      }
    }
  }

  /**
   * Abort and clear any orphaned speculative calls that were never consumed
   * (e.g. denied by `tools/pre-execute` or aborted turn).
   */
  cleanupOrphanedSpeculativeCalls() {
    for (const [id, entry] of [...this.speculativeCalls.entries()]) {
      if (!entry.consumed) {
        try { entry.abortController?.abort?.(new Error('Speculative call unused')); } catch (_) {}
      }
      this.speculativeCalls.delete(id);
    }
  }

  getStats() {
    return { ...this.stats };
  }
}
