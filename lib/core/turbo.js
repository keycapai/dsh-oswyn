/**
 * dsh-oswyn/core/turbo — OSWYN v2.5 Turbo Pipeline Coordinator.
 *
 * Implements call-first / summary-after pipelining so the harness can dispatch
 * the next tool call as soon as its arguments finish streaming, overlapping tool
 * execution with trailing `result-summary` generation.
 *
 * Key invariants:
 *   1. Default OFF (`turboMode: false`) because call-first / deferred summary
 *      application can alter prefix stability and reduce KV-cache hit rate.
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
 * Determine whether extended thinking / reasoning mode is active for this step.
 * Checks explicit flags on context/session/model and recent assistant blocks.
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

  const msg = opts.lastAssistantMessage;
  if (msg) {
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim().length > 0) {
      return true;
    }
    if (typeof msg.reasoning === 'string' && msg.reasoning.trim().length > 0) {
      return true;
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block) continue;
        if (block.type === 'thinking' || block.type === 'reasoning') return true;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.includes('<think>')) {
          return true;
        }
      }
    } else if (typeof msg.content === 'string' && msg.content.includes('<think>')) {
      return true;
    }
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
      summaryStreamMsTotal: 0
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
        try {
          await Promise.race([
            entry.summaryPromise,
            new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })
          ]);
        } finally {
          if (timer) clearTimeout(timer);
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

  getStats() {
    return { ...this.stats };
  }
}
