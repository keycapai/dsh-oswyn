/**
 * dsh-oswyn/core/timing — real wall-clock timing metrics for OSWYN extra output
 * and v2.5 Turbo pipelining (saved overlap time & wait time).
 *
 * Measures directly from DSH's `assistant/message` stream chunks (`time0` + `dt[]`
 * + `texts[]`) and `tool/call` -> `tool/result` timestamps, and merges with live
 * in-memory `TurboStreamCoordinator` stats when available.
 *
 * Pure module: no node:fs, no ctx.
 *
 * @module dsh-oswyn/core/timing
 */

const OSWYN_FENCE_SPAN_RE = /(?:```(?:(?:dsh[-_])?(?:result|reply)[-_]summary)\b[^\n]*\n[\s\S]*?(?:```|$)|<(?:dsh[-_])?(?:result|reply)[-_]summary(?:\s[^>]*)?>[\s\S]*?(?:<\/(?:dsh[-_])?(?:result|reply)[-_]summary>|$))/gi;
const RESULT_SUMMARY_ONLY_RE = /(?:```(?:(?:dsh[-_])?result[-_]summary)\b|<(?:dsh[-_])?result[-_]summary(?:\s|>))/i;

function posNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function posInt(v) {
  return Math.round(posNum(v));
}

export function emptyTimingStats() {
  return {
    extraOutputMs: 0,
    extraOutputSteps: 0,
    turboSavedMs: 0,
    turboWaitMs: 0,
    netExtraMs: 0,
    stepsCallFirst: 0,
    stepsSummaryFirst: 0,
    thinkingFallbacks: 0,
    summaryCompletedBeforeTool: 0,
    summaryCompletedAfterTool: 0
  };
}

/**
 * Compute exact millisecond streaming duration of all OSWYN summary/memo fences
 * inside one `text-chunks` stream item (`{ time0, dt[], texts[] }`).
 *
 * @param {object} item
 * @returns {{ ms: number, hasAnyFence: boolean, hasResultSummary: boolean }}
 */
function measureTextChunksOswynMs(item) {
  if (!item || !Array.isArray(item.texts) || item.texts.length === 0) {
    return { ms: 0, hasAnyFence: false, hasResultSummary: false };
  }
  const texts = item.texts;
  const dt = Array.isArray(item.dt) ? item.dt : [];
  const fullText = texts.join('');
  if (!fullText) return { ms: 0, hasAnyFence: false, hasResultSummary: false };

  OSWYN_FENCE_SPAN_RE.lastIndex = 0;
  const spans = [];
  let match;
  while ((match = OSWYN_FENCE_SPAN_RE.exec(fullText)) !== null) {
    if (match[0].length > 0) {
      spans.push([match.index, match.index + match[0].length]);
    }
  }
  if (spans.length === 0) {
    return { ms: 0, hasAnyFence: false, hasResultSummary: false };
  }

  const hasResultSummary = RESULT_SUMMARY_ONLY_RE.test(fullText);
  let totalMs = 0;
  let offset = 0;
  for (let i = 0; i < texts.length; i += 1) {
    const chunkText = typeof texts[i] === 'string' ? texts[i] : '';
    const chunkLen = chunkText.length;
    const chunkStart = offset;
    const chunkEnd = offset + chunkLen;
    offset = chunkEnd;

    const chunkDt = posNum(dt[i]);
    if (chunkDt <= 0 || chunkLen <= 0) continue;

    let covered = 0;
    for (let s = 0; s < spans.length; s += 1) {
      const ovStart = Math.max(chunkStart, spans[s][0]);
      const ovEnd = Math.min(chunkEnd, spans[s][1]);
      if (ovEnd > ovStart) covered += (ovEnd - ovStart);
    }
    if (covered > 0) {
      totalMs += covered >= chunkLen ? chunkDt : (chunkDt * (covered / chunkLen));
    }
  }

  return {
    ms: Math.round(totalMs),
    hasAnyFence: true,
    hasResultSummary
  };
}

/**
 * Measure OSWYN extra output duration and call/summary ordering for one
 * `assistant/message` session event.
 *
 * @param {object} event
 * @returns {{
 *   extraOutputMs: number,
 *   trailingSummaryMs: number,
 *   hasAnyFence: boolean,
 *   hasResultSummary: boolean,
 *   hasToolCall: boolean,
 *   hasReasoning: boolean,
 *   isCallFirst: boolean,
 *   turn: number|null,
 *   step: number|null
 * }}
 */
export function measureAssistantStreamTiming(event) {
  const empty = {
    extraOutputMs: 0,
    trailingSummaryMs: 0,
    hasAnyFence: false,
    hasResultSummary: false,
    hasToolCall: false,
    hasReasoning: false,
    isCallFirst: false,
    turn: Number.isFinite(Number(event?.data?.turn)) ? Math.trunc(Number(event.data.turn)) : null,
    step: Number.isFinite(Number(event?.data?.step)) ? Math.trunc(Number(event.data.step)) : null
  };
  const stream = event?.data?.stream;
  if (!Array.isArray(stream) || stream.length === 0) return empty;

  let extraOutputMs = 0;
  let trailingSummaryMs = 0;
  let hasAnyFence = false;
  let hasResultSummary = false;
  let hasToolCall = false;
  let hasReasoning = false;
  let sawToolCall = false;
  let summaryAfterToolCall = false;

  for (let i = 0; i < stream.length; i += 1) {
    const item = stream[i];
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning-chunks') {
      hasReasoning = true;
    } else if (item.type === 'tool-call-chunks') {
      hasToolCall = true;
      sawToolCall = true;
    } else if (item.type === 'text-chunks') {
      const m = measureTextChunksOswynMs(item);
      if (m.hasAnyFence) {
        hasAnyFence = true;
        extraOutputMs += m.ms;
        if (m.hasResultSummary) {
          hasResultSummary = true;
          if (sawToolCall) {
            summaryAfterToolCall = true;
            trailingSummaryMs += m.ms;
          }
        }
      }
    }
  }

  return {
    extraOutputMs: Math.round(extraOutputMs),
    trailingSummaryMs: Math.round(trailingSummaryMs),
    hasAnyFence,
    hasResultSummary,
    hasToolCall,
    hasReasoning,
    isCallFirst: hasToolCall && summaryAfterToolCall,
    turn: empty.turn,
    step: empty.step
  };
}

function eventTimestampMs(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const raw = ev.ts ?? ev.time ?? ev.timestamp;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Compute per-session OSWYN timing metrics from session events
 * (`assistant/message`, `tool/call`, `tool/result`).
 *
 * @param {Array<object>} events
 * @returns {ReturnType<typeof emptyTimingStats>}
 */
export function computeTimingFromEvents(events = []) {
  const stats = emptyTimingStats();
  if (!Array.isArray(events) || events.length === 0) return stats;

  // Map "turn:step" -> { minCallTs, maxResultTs } for real tool execution wall time.
  const stepToolSpan = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || (ev.type !== 'tool/call' && ev.type !== 'tool/result')) continue;
    const t = Number(ev.data?.turn);
    const s = Number(ev.data?.step);
    const ts = eventTimestampMs(ev);
    if (!Number.isFinite(t) || !Number.isFinite(s) || ts === null) continue;
    const key = `${Math.trunc(t)}:${Math.trunc(s)}`;
    let span = stepToolSpan.get(key);
    if (!span) {
      span = { minCallTs: null, maxResultTs: null };
      stepToolSpan.set(key, span);
    }
    if (ev.type === 'tool/call') {
      if (span.minCallTs === null || ts < span.minCallTs) span.minCallTs = ts;
    } else if (ev.type === 'tool/result') {
      if (span.maxResultTs === null || ts > span.maxResultTs) span.maxResultTs = ts;
    }
  }

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev || ev.type !== 'assistant/message' || ev.ignorable) continue;
    const m = measureAssistantStreamTiming(ev);
    if (m.hasAnyFence) {
      stats.extraOutputMs += m.extraOutputMs;
      stats.extraOutputSteps += 1;
    }
    if (m.hasToolCall && m.hasResultSummary) {
      if (m.isCallFirst) {
        stats.stepsCallFirst += 1;
        let toolExecMs = 0;
        if (m.turn !== null && m.step !== null) {
          const span = stepToolSpan.get(`${m.turn}:${m.step}`);
          if (span && span.minCallTs !== null && span.maxResultTs !== null && span.maxResultTs > span.minCallTs) {
            toolExecMs = span.maxResultTs - span.minCallTs;
          }
        }
        const overlap = Math.min(m.trailingSummaryMs, toolExecMs);
        const wait = Math.max(0, m.trailingSummaryMs - toolExecMs);
        stats.turboSavedMs += overlap;
        stats.turboWaitMs += wait;
        if (toolExecMs > 0) {
          if (m.trailingSummaryMs <= toolExecMs) stats.summaryCompletedBeforeTool += 1;
          else stats.summaryCompletedAfterTool += 1;
        }
      } else {
        stats.stepsSummaryFirst += 1;
        if (m.hasReasoning) stats.thinkingFallbacks += 1;
      }
    }
  }

  stats.extraOutputMs = posInt(stats.extraOutputMs);
  stats.turboSavedMs = posInt(stats.turboSavedMs);
  stats.turboWaitMs = posInt(stats.turboWaitMs);
  stats.netExtraMs = Math.max(0, stats.extraOutputMs - stats.turboSavedMs);
  return stats;
}

/**
 * Merge event-log timing with live in-memory `TurboStreamCoordinator.getStats()`.
 * Never fabricates numbers; prefers whichever source observed the real overlap/wait.
 *
 * @param {object|null} fromLog
 * @param {object|null} turboStats
 * @returns {ReturnType<typeof emptyTimingStats>}
 */
export function mergeTimingStats(fromLog, turboStats) {
  const base = { ...emptyTimingStats(), ...(fromLog && typeof fromLog === 'object' ? fromLog : {}) };
  if (turboStats && typeof turboStats === 'object') {
    const liveSaved = posInt(turboStats.overlappedMsTotal);
    const liveWait = posInt(Math.max(posNum(turboStats.awaitWaitMsTotal), posNum(turboStats.tailWaitMsTotal)));
    const liveSummaryMs = posInt(turboStats.summaryStreamMsTotal);
    const liveEarlyDispatches = posInt(turboStats.earlyDispatches);

    base.extraOutputMs = Math.max(posInt(base.extraOutputMs), liveSummaryMs);
    base.turboSavedMs = Math.max(posInt(base.turboSavedMs), liveSaved);
    base.turboWaitMs = Math.max(posInt(base.turboWaitMs), liveWait);
    // Only count steps that ACTUALLY ran call-first (observed in stream log or
    // early-dispatched in TurboStreamCoordinator), never pre-step prompt guesses.
    base.stepsCallFirst = Math.max(posInt(base.stepsCallFirst), liveEarlyDispatches);
    if (posInt(base.stepsSummaryFirst) === 0 && posInt(base.stepsCallFirst) === 0 && posInt(base.extraOutputSteps) > 0) {
      base.stepsSummaryFirst = Math.max(posInt(base.stepsSummaryFirst), posInt(turboStats.stepsSummaryFirst));
      base.thinkingFallbacks = Math.max(posInt(base.thinkingFallbacks), posInt(turboStats.thinkingFallbacks));
    }
    base.summaryCompletedBeforeTool = Math.max(posInt(base.summaryCompletedBeforeTool), posInt(turboStats.summaryCompletedBeforeTool));
    base.summaryCompletedAfterTool = Math.max(posInt(base.summaryCompletedAfterTool), posInt(turboStats.summaryCompletedAfterTool));
  }
  base.extraOutputMs = posInt(base.extraOutputMs);
  base.extraOutputSteps = posInt(base.extraOutputSteps);
  base.turboSavedMs = posInt(base.turboSavedMs);
  base.turboWaitMs = posInt(base.turboWaitMs);
  base.netExtraMs = Math.max(0, base.extraOutputMs - base.turboSavedMs);
  return base;
}

/**
 * Aggregate an array of per-session timing stats into global totals.
 *
 * @param {Array<object|null>} list
 * @returns {ReturnType<typeof emptyTimingStats>}
 */
export function aggregateTimingStats(list = []) {
  const total = emptyTimingStats();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    total.extraOutputMs += posInt(item.extraOutputMs);
    total.extraOutputSteps += posInt(item.extraOutputSteps);
    total.turboSavedMs += posInt(item.turboSavedMs);
    total.turboWaitMs += posInt(item.turboWaitMs);
    total.stepsCallFirst += posInt(item.stepsCallFirst);
    total.stepsSummaryFirst += posInt(item.stepsSummaryFirst);
    total.thinkingFallbacks += posInt(item.thinkingFallbacks);
    total.summaryCompletedBeforeTool += posInt(item.summaryCompletedBeforeTool);
    total.summaryCompletedAfterTool += posInt(item.summaryCompletedAfterTool);
  }
  total.netExtraMs = Math.max(0, total.extraOutputMs - total.turboSavedMs);
  return total;
}
