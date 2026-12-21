/**
 * dsh-oswyn/session/surface — the ONLY layer allowed to call session.append.
 *
 * Wraps the exact canonical surface operations validated against the real
 * dsh-session kernel (see @deepseek-ai/dsh-session/lib/types/surface.js):
 *
 *   SURFACE_EVENT_TYPES = { system/message, developer/message, user/message,
 *                           assistant/message, tool/result }
 *   - tool/call is NOT surface-eligible → its args cannot carry surfaceOp.
 *   - assistant/message CANNOT carry sourceEventSeqs → its raw replace always
 *     throws. We never attempt it.
 *
 * Negative-delta reality (mirrors dsh-billion-context-native):
 *   1. tool result = a single-node tool/result surfaceOp:replace (content-only).
 *   2. reply compression / whole-discard = a user/message checkpoint event with
 *      surfaceOp:{op:'replace',startSeq,endSeq} + sourceEventSeqs covering the
 *      entire shadowed range. foldSurface splices those nodes out of the
 *      surface, so deriveMessages() returns strictly fewer/shorter messages.
 *
 * Every call degrades gracefully: on any kernel error we return {ok:false,reason}
 * and never throw to the caller/user.
 *
 * Pure aside from the session handle it is handed; no node:fs.
 *
 * @module dsh-oswyn/session/surface
 */

/** Extract the plain-text of a tool/result or message event. */
export function getEventText(event) {
  const blocks = event?.data?.message?.content ?? event?.data?.content;
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('\n');
}

/** Resolve a tool name for an event (direct source, then via sourceEventSeqs across hops). */
export function getToolName(session, event) {
  if (!event) return undefined;
  let cur = event;
  const seen = new Set();
  for (let hop = 0; hop < 8 && cur; hop += 1) {
    const direct = cur.data?.message?.source?.toolName ?? cur.data?.toolName;
    if (direct) return String(direct);
    const srcs = cur.sourceEventSeqs;
    if (!Array.isArray(srcs)) break;
    let next = null;
    for (const srcSeq of srcs) {
      if (seen.has(srcSeq)) continue;
      seen.add(srcSeq);
      let srcEv;
      if (typeof session?.eventAt === 'function') {
        srcEv = session.eventAt(srcSeq);
      } else if (typeof session?.snapshotEvents === 'function') {
        srcEv = session.snapshotEvents().find((e) => e?.seq === srcSeq);
      }
      if (srcEv?.type === 'tool/call' && srcEv.data?.name) {
        return String(srcEv.data.name);
      }
      if (srcEv?.type === 'tool/result' && !next) {
        next = srcEv;
      }
    }
    cur = next;
  }
  const callId = event.data?.message?.source?.callId || event.data?.message?.toolCallId || event.data?.callId;
  if (callId && typeof session?.snapshotEvents === 'function') {
    const callEv = session.snapshotEvents().find((e) => e?.type === 'tool/call' && (e.data?.callId === callId || e.data?.id === callId));
    if (callEv?.data?.name) return String(callEv.data.name);
  }
  const text = getEventText(event).trim();
  if (/^(?:Error:\s*code run failed)/i.test(text)) {
    return 'run_code';
  }
  if (/(?:\[genui-validation\]|^UI validation result:)/i.test(text)) {
    return 'validate_dsh_ui';
  }
  return undefined;
}

/** Measure the character length of tool-call arguments (0 when empty or "{}"). */
export function measureArgsLen(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '{}' || trimmed === 'null') return 0;
    return raw.length;
  }
  if (raw && typeof raw === 'object') {
    try {
      const s = JSON.stringify(raw);
      if (!s || s === '{}' || s === 'null') return 0;
      return s.length;
    } catch (_) {
      return 0;
    }
  }
  return 0;
}

/**
 * Resolve the character length of the tool-call input arguments corresponding
 * to a tool/result event or callId. Scans both `tool/call` events and
 * `assistant/message` tool-call blocks (`block.callId || block.id`).
 */
export function getCallInputChars(session, event, explicitCallId = '') {
  if (!session || typeof session.snapshotEvents !== 'function') return 0;
  let callId = String(
    explicitCallId
    || event?.data?.message?.source?.callId
    || event?.data?.message?.toolCallId
    || event?.data?.callId
    || ''
  );
  const all = session.snapshotEvents();
  if (!callId && event && Array.isArray(event.sourceEventSeqs)) {
    for (const s of event.sourceEventSeqs) {
      const srcEv = typeof session.eventAt === 'function' ? session.eventAt(s) : all.find((e) => e?.seq === s);
      if (srcEv?.type === 'tool/call' && (srcEv.data?.callId || srcEv.data?.id)) {
        callId = String(srcEv.data.callId || srcEv.data.id);
        break;
      }
    }
  }
  if (!callId) return 0;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const ev = all[i];
    if (!ev) continue;
    if (ev.type === 'tool/call' && (ev.data?.callId === callId || ev.data?.id === callId)) {
      const len = measureArgsLen(ev.data?.arguments ?? ev.data?.input);
      if (len > 0) return len;
    }
    if (ev.type === 'assistant/message') {
      const blocks = ev.data?.message?.content ?? ev.data?.content;
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (b && b.type === 'tool-call' && (b.callId === callId || b.id === callId)) {
            const len = measureArgsLen(b.arguments ?? b.input);
            if (len > 0) return len;
          }
        }
      }
    }
  }
  return 0;
}

/** Whether the surface currently shows this seq (i.e. it was not already replaced). */
export function isOnSurface(session, seq) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return true; // cannot tell → optimistically allow
  return nodes.includes(seq);
}

/**
 * Collect the current model-visible surface as `{ seq, type, message }` pairs, in order.
 *
 * This is the ONLY honest view of what the next request will carry: the kernel builds
 * requests from `session.deriveMessages()`, which folds the surface nodes through any
 * registered message projections. Anything else (the pre-step claim, the raw event log)
 * is a different quantity.
 *
 * @param {object} session
 * @returns {Array<{seq:number,type:string,message:object}>}
 */
export function collectSurfaceMessages(session) {
  let nodes;
  try {
    nodes = session?.surface?.nodes;
  } catch (_) {
    return [];
  }
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return [];
  const out = [];
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (!event) continue;
    let message;
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.data?.message ?? event.data);
    } catch (_) { message = undefined; }
    if (!message) continue;
    out.push({ seq, type: event.type, message });
  }
  return out;
}

/**
 * Collect the current surface nodes BEFORE message projections (such as `oswyn/distill`).
 *
 * Because intra-step compression uses `surfaceOp: { op: 'replace' }` to swap shadowed
 * nodes out of `session.surface.nodes`, reading each surface node's raw event message
 * yields the exact post-intra-step-compression state while bypassing turn-level
 * `oswyn/distill` projection placeholders.
 *
 * @param {object} session
 * @returns {Array<{seq:number,type:string,message:object,event:object}>}
 */
export function collectUnprojectedSurfaceMessages(session) {
  let nodes;
  try {
    nodes = session?.surface?.nodes;
  } catch (_) {
    return [];
  }
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return [];
  const out = [];
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (!event) continue;
    const message = event.type === 'user/message'
      ? event.data
      : (event.data?.message ?? event.data);
    if (!message) continue;
    if ((event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message')
      && Array.isArray(message.content) && message.content.length === 0) {
      continue;
    }
    out.push({ seq, type: event.type, message, event });
  }
  return out;
}

/**
 * Replace a single tool/result node with new content (content-only rewrite).
 * The kernel requires exactly one shadowed node and that ONLY content changes,
 * so we copy the original data and swap message.content.
 *
 * @param {object} session
 * @param {number} seq  target tool/result seq
 * @param {Array<{type:'text',text:string}>} content  new content blocks
 * @returns {{ok:boolean, seq?:number, event?:object, reason?:string}}
 */
export function appendToolResultReplace(session, seq, content) {
  try {
    if (!session || typeof session.append !== 'function') {
      return { ok: false, reason: 'no session.append' };
    }
    const orig = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!orig) return { ok: false, reason: `no event at seq ${seq}` };
    if (orig.type !== 'tool/result') {
      return { ok: false, reason: `seq ${seq} is ${orig.type}, not tool/result` };
    }
    if (!isOnSurface(session, seq)) {
      return { ok: false, reason: `seq ${seq} already replaced (not on surface)` };
    }
    const origData = orig.data;
    const replacementData = {
      ...origData,
      message: { ...origData.message, content }
    };
    const event = session.append('tool/result', replacementData, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq]
    });
    return { ok: true, seq, event };
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
}

/** Build the inclusive integer range [start..end]. */
function denseRange(startSeq, endSeq) {
  const first = Math.min(startSeq, endSeq);
  const last = Math.max(startSeq, endSeq);
  const out = [];
  for (let s = first; s <= last; s += 1) out.push(s);
  return out;
}

/**
 * Replace an entire surface range [startSeq..endSeq] with a single user/message
 * checkpoint carrying `text`. This is the ONLY correct negative-delta path for
 * reply compression and whole-discard: the kernel splices every shadowed node
 * out of the surface, so deriveMessages() gets one short memo where N messages
 * used to be.
 *
 * The checkpoint data IS the message (user/message derives as event.data), and
 * sourceEventSeqs must cover EVERY shadowed surface node plus any of their
 * source refs, hence we pass the dense range.
 *
 * @param {object} session
 * @param {number} startSeq
 * @param {number} endSeq
 * @param {string} text
 * @param {{seqs?:number[], source?:object}} [opts] extra explicit source seqs
 * @returns {{ok:boolean, seq?:number, event?:object, reason?:string}}
 */
export function appendCheckpointReplace(session, startSeq, endSeq, text, opts = {}) {
  try {
    if (!session || typeof session.append !== 'function') {
      return { ok: false, reason: 'no session.append' };
    }
    const first = Math.min(startSeq, endSeq);
    const last = Math.max(startSeq, endSeq);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0) {
      return { ok: false, reason: `invalid range ${startSeq}..${endSeq}` };
    }
    const nextSeq = typeof session.seq === 'number'
      ? session.seq
      : (session.log ? session.log.length : undefined);
    if (typeof nextSeq === 'number' && last >= nextSeq) {
      return { ok: false, reason: `range end ${last} >= next seq ${nextSeq} (must reference earlier events)` };
    }
    if (!isOnSurface(session, first) || !isOnSurface(session, last)) {
      return { ok: false, reason: `range ${first}..${last} not fully on current surface` };
    }
    // Exact shadowed surface nodes when supplied (preserves post-intra-step-compression
    // tool/result seqs for history_recall without pulling in already-shadowed raw seqs);
    // otherwise fall back to the dense range.
    const srcSet = new Set(
      Array.isArray(opts.shadowedSeqs) && opts.shadowedSeqs.length > 0
        ? opts.shadowedSeqs.filter((s) => Number.isInteger(s) && s >= 0)
        : denseRange(first, last)
    );
    // Always include every live node sitting inside `session.surface.nodes[first..last]`
    // (e.g. emptied mid-turn `system/message` nodes that `collectSurfaceMessages` omits
    // because `deriveEventMessage` returns undefined for them), otherwise the DSH kernel
    // rejects the replace with `sourceEventSeqs must include every shadowed surface node`.
    const liveSurfaceNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null;
    if (liveSurfaceNodes) {
      const sIdx = liveSurfaceNodes.indexOf(first);
      const eIdx = liveSurfaceNodes.indexOf(last);
      if (sIdx >= 0 && eIdx >= sIdx) {
        for (let i = sIdx; i <= eIdx; i += 1) {
          const s = liveSurfaceNodes[i];
          if (Number.isInteger(s) && s >= 0) srcSet.add(s);
        }
      }
    }
    if (Array.isArray(opts.seqs)) {
      for (const s of opts.seqs) if (Number.isInteger(s) && s < first) srcSet.add(s);
    }
    const sourceEventSeqs = [...srcSet].sort((a, b) => a - b);
    // user/message: the event DATA *is* the message (kernel derives it directly),
    // and the kernel REQUIRES a non-empty string id ("lacks an identified message"
    // otherwise). assistant/system/developer/tool events instead nest it under
    // data.message — user/message is the exception.
    const data = {
      id: 'oswyn-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
      role: 'user',
      source: opts.source ?? { kind: 'oswyn-compaction' },
      content: [{ type: 'text', text: String(text) }]
    };
    const event = session.append('user/message', data, {
      surfaceOp: { op: 'replace', startSeq: first, endSeq: last },
      sourceEventSeqs
    });
    return { ok: true, seq: event.seq, event };
  } catch (error) {
    return { ok: false, reason: String(error && error.message ? error.message : error) };
  }
}

/**
 * Record session activity timestamp (defaults to Date.now()).
 * Updates session.lastActiveTime.
 *
 * @param {object} session
 * @param {number} [timestamp]
 * @returns {number}
 */
export function recordSessionActivity(session, timestamp = Date.now()) {
  if (!session || typeof session !== 'object') return timestamp;
  session.lastActiveTime = timestamp;
  return timestamp;
}

/**
 * Retrieve the most recent active epoch timestamp for a session.
 * Checks session.lastActiveTime first, then falls back to the timestamp
 * of the latest event in session.snapshotEvents().
 *
 * @param {object} session
 * @returns {number|undefined}
 */
export function getSessionLastActiveTime(session) {
  if (!session || typeof session !== 'object') return undefined;
  if (typeof session.lastActiveTime === 'number') return session.lastActiveTime;
  if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents();
    if (Array.isArray(events) && events.length > 0) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const t = events[i]?.time ?? events[i]?.data?.time;
        if (typeof t === 'number') return t;
      }
    }
  }
  return undefined;
}

/**
 * Determine if server-side KV-cache is expired based on session idle time.
 * Evaluates idleMs = now - lastActiveTime against cacheTtlHours * 3600 * 1000 (default: 24h).
 * Also accepts cacheTtlSeconds for backwards compatibility and high-precision testing.
 * Supports explicit test hook forceCacheExpired (via options or session).
 *
 * @param {object} [session]
 * @param {object} [options]
 * @param {boolean} [options.forceCacheExpired]
 * @param {number} [options.cacheTtlHours]
 * @param {number} [options.cacheTtlSeconds]
 * @param {number} [options.lastActiveTime]
 * @param {number} [options.now]
 * @param {number} [options.idleMs]
 * @returns {boolean}
 */
export function isCacheExpired(session, options = {}) {
  // Test hook / explicit override: options takes precedence over session
  if (typeof options?.forceCacheExpired === 'boolean') {
    return options.forceCacheExpired;
  }
  if (typeof session?.forceCacheExpired === 'boolean') {
    return session.forceCacheExpired;
  }

  let ttlMs;
  if (Number.isFinite(options?.cacheTtlSeconds)) {
    ttlMs = options.cacheTtlSeconds * 1000;
  } else if (Number.isFinite(options?.cacheTtlHours)) {
    ttlMs = options.cacheTtlHours * 3600 * 1000;
  } else if (Number.isFinite(session?.cacheTtlSeconds)) {
    ttlMs = session.cacheTtlSeconds * 1000;
  } else if (Number.isFinite(session?.cacheTtlHours)) {
    ttlMs = session.cacheTtlHours * 3600 * 1000;
  } else if (Number.isFinite(session?.config?.cacheTtlHours)) {
    ttlMs = session.config.cacheTtlHours * 3600 * 1000;
  } else if (Number.isFinite(session?.config?.cacheTtlSeconds)) {
    ttlMs = session.config.cacheTtlSeconds * 1000;
  } else {
    // Default 24 hours
    ttlMs = 24 * 3600 * 1000;
  }

  const now = Number.isFinite(options?.now) ? options.now : Date.now();
  let lastActive = Number.isFinite(options?.lastActiveTime)
    ? options.lastActiveTime
    : getSessionLastActiveTime(session);

  if (lastActive === undefined || lastActive === null) {
    // If no prior activity recorded, the session is fresh (cache is not expired)
    return false;
  }

  const idleMs = Number.isFinite(options?.idleMs)
    ? options.idleMs
    : Math.max(0, now - lastActive);

  return idleMs >= ttlMs;
}

/**
 * Set active recall modality for a specific round on the session.
 *
 * @param {object} session
 * @param {number} round
 * @param {'think'|'tool'|'both'} [mode='think']
 */
export function setRoundRecall(session, round, mode = 'think') {
  if (!session || typeof session !== 'object') return;
  if (!session.activeRecalls) {
    session.activeRecalls = new Map();
  }
  const m = (mode === 'think' || mode === 'tool' || mode === 'both') ? mode : 'think';
  session.activeRecalls.set(Number(round), m);
}

/**
 * Clear active recall for a specific round, or all rounds if round is omitted.
 *
 * @param {object} session
 * @param {number} [round]
 */
export function clearRoundRecall(session, round) {
  if (!session?.activeRecalls) return;
  if (round === undefined) {
    session.activeRecalls.clear();
  } else {
    session.activeRecalls.delete(Number(round));
  }
}

/**
 * Initialize active recall state and methods on a session handle if missing.
 *
 * @param {object} session
 */
export function initSessionRecallState(session) {
  if (!session || typeof session !== 'object') return;
  if (!session.activeRecalls) {
    session.activeRecalls = new Map();
  }
  if (typeof session.setRoundRecall !== 'function') {
    session.setRoundRecall = (round, mode) => setRoundRecall(session, round, mode);
  }
  if (typeof session.clearRoundRecall !== 'function') {
    session.clearRoundRecall = (round) => clearRoundRecall(session, round);
  }
}

/**
 * Inspect the tail of a DSH session log to determine whether a turn and step
 * are currently open. DSH format v4 (`Relationships.requireStep`) rejects any
 * `system/message` written outside an open `step/start ... step/end` span.
 *
 * Returns:
 * - `{ inspectable: true, turn, step }` when the session exposes its event log
 *   (`turn`/`step` are `null` if none is currently open)
 * - `{ inspectable: false, turn: null, step: null }` for minimal test mocks
 */
function resolveOpenTurnAndStep(session) {
  const hasEventAt = typeof session?.eventAt === 'function' && Number.isInteger(session?.seq) && session.seq > 0;
  const hasSnapshot = typeof session?.snapshotEvents === 'function';
  if (!hasEventAt && !hasSnapshot) {
    return { inspectable: false, turn: null, step: null };
  }
  let sawStepEnd = false;
  if (hasEventAt) {
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq);
      if (!ev) continue;
      if (ev.type === 'turn/end') return { inspectable: true, turn: null, step: null };
      if (ev.type === 'step/end') { sawStepEnd = true; continue; }
      if (ev.type === 'step/start') {
        if (sawStepEnd) return { inspectable: true, turn: ev.data?.turn ?? null, step: null };
        const t = Number(ev.data?.turn);
        const s = Number(ev.data?.step);
        return {
          inspectable: true,
          turn: Number.isInteger(t) && t > 0 ? t : null,
          step: Number.isInteger(s) && s > 0 ? s : null
        };
      }
      if (ev.type === 'turn/start') {
        const t = Number(ev.data?.turn);
        return { inspectable: true, turn: Number.isInteger(t) && t > 0 ? t : null, step: null };
      }
    }
    return { inspectable: true, turn: null, step: null };
  }
  const events = session.snapshotEvents();
  if (!Array.isArray(events)) return { inspectable: false, turn: null, step: null };
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === 'turn/end') return { inspectable: true, turn: null, step: null };
    if (ev.type === 'step/end') { sawStepEnd = true; continue; }
    if (ev.type === 'step/start') {
      if (sawStepEnd) return { inspectable: true, turn: ev.data?.turn ?? null, step: null };
      const t = Number(ev.data?.turn);
      const s = Number(ev.data?.step);
      return {
        inspectable: true,
        turn: Number.isInteger(t) && t > 0 ? t : null,
        step: Number.isInteger(s) && s > 0 ? s : null
      };
    }
    if (ev.type === 'turn/start') {
      const t = Number(ev.data?.turn);
      return { inspectable: true, turn: Number.isInteger(t) && t > 0 ? t : null, step: null };
    }
  }
  return { inspectable: true, turn: null, step: null };
}

/**
 * Replace a single `system/message` surface node in-place using the native
 * `system/message` event type. Passing an empty `content: []` silences a
 * mid-turn system node (the kernel projects empty system nodes to 0 messages);
 * passing a merged `system-prompt` message rewrites Node 0 in-place.
 *
 * Defers (`ok: false`) when the session log is inspectable but no `step/start`
 * span is currently open, because DSH format v4 rejects a `system/message`
 * outside an open step.
 *
 * @param {object} session
 * @param {number} targetSeq
 * @param {object} message
 * @param {{turn?:number, step?:number}} [opts]
 * @returns {{ok:boolean, seq?:number, reason?:string}}
 */
export function appendSystemReplace(session, targetSeq, message, opts = {}) {
  if (!session || typeof session.append !== 'function') {
    return { ok: false, reason: 'session.append unavailable' };
  }
  if (!Number.isInteger(targetSeq) || targetSeq < 0) {
    return { ok: false, reason: 'invalid targetSeq' };
  }
  const open = resolveOpenTurnAndStep(session);
  if (open.inspectable && (open.turn === null || open.step === null)) {
    return { ok: false, reason: 'no open turn/step for system/message (deferred to avoid v4 log corruption)' };
  }
  const turn = open.inspectable
    ? open.turn
    : (Number.isFinite(Number(opts.turn)) && Number(opts.turn) > 0
      ? Math.trunc(Number(opts.turn))
      : (Number.isFinite(Number(session.turn)) && Number(session.turn) > 0 ? Math.trunc(Number(session.turn)) : 1));
  const step = open.inspectable
    ? open.step
    : (Number.isFinite(Number(opts.step)) && Number(opts.step) > 0
      ? Math.trunc(Number(opts.step))
      : (Number.isFinite(Number(session.step)) && Number(session.step) > 0 ? Math.trunc(Number(session.step)) : 1));
  // DSH format v4 strictly requires `message.id` to be a non-empty string on
  // every `system/message` event ("format v4 system message id requires a string with content").
  const existingId = typeof message?.id === 'string' && message.id.trim().length > 0 ? message.id.trim() : '';
  const generatedId = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : ('oswyn-sys-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
  const normalizedMessage = {
    role: 'system',
    ...(message && typeof message === 'object' ? message : {}),
    id: existingId || generatedId
  };
  try {
    const appended = session.append('system/message', {
      turn,
      step,
      message: normalizedMessage
    }, {
      surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq },
      sourceEventSeqs: [targetSeq]
    });
    const newSeq = Number.isInteger(appended?.seq) ? appended.seq
      : (Number.isInteger(session.seq) ? session.seq - 1 : targetSeq);
    return { ok: true, seq: newSeq };
  } catch (err) {
    return { ok: false, reason: String(err && err.message ? err.message : err) };
  }
}

