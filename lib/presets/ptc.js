/**
 * dsh-oswyn/presets/ptc — Programmatic Tool Calling (PTC / `run_code`) preset.
 *
 * Isolates all PTC-specific logic (`tool/ptc-dispatch` subcall collection,
 * per-subcall policy discard, outer `run_code` prefix truncation vs full
 * `allDiscarded` input+output discard) while reusing core primitives and modes.
 *
 * Distinction between Compress and Discard in PTC:
 *   - Subcall Compress (when `!allDiscarded`): ONLY replaces the outer `run_code`
 *     output (`inputChars = 0`, `before = outputChars`), preserving the `run_code`
 *     JavaScript code arguments in `assistant/message` intact.
 *   - Whole-PTC Discard (when `allDiscarded === true` or `discard entire-ptc`):
 *     Replaces BOTH the outer `run_code` input code arguments (`markCallArgsDiscarded`)
 *     AND the output (`before = outputChars + inputChars`).
 *
 * @module dsh-oswyn/presets/ptc
 */

import { encodeMeta, hasMeta } from '../core/markers.js';
import {
  compressOutputOnly,
  isAutoCompressSkipped,
  markCallArgsDiscarded
} from '../core/primitives.js';
import {
  appendToolResultReplace,
  getCallInputChars,
  getEventText,
  getToolName,
  isOnSurface,
  measureArgsLen
} from '../session/surface.js';
import {
  matchesToolName,
  meaningfulFailureLine,
  planAutoCompress,
  planAutoDiscard,
  isFailureResult
} from '../session/auto-policy.js';
import { CONFIG_DEFAULTS } from '../config.js';

function blocksText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function sourceCallId(event) {
  return String(
    event?.data?.message?.source?.callId
    || event?.data?.message?.toolCallId
    || event?.data?.message?.callId
    || ''
  );
}

/** Collect the `tool/ptc-dispatch` events belonging to one outer `run_code` result. */
export function collectPtcSubcalls(session, resultEvent) {
  const rootCallId = sourceCallId(resultEvent);
  if (!rootCallId || typeof session?.snapshotEvents !== 'function') return [];
  const all = session.snapshotEvents();
  const out = [];
  for (const ev of all) {
    if (!ev || typeof ev.seq !== 'number' || ev.seq >= resultEvent.seq) continue;
    if (ev.type !== 'tool/ptc-dispatch') continue;
    const d = ev.data || {};
    if (String(d.rootCallId || '') !== rootCallId) continue;
    const text = blocksText(d.content);
    let isError = d.isError === true;
    if (!isError) {
      if (typeof d.exitCode === 'number' && d.exitCode !== 0) {
        isError = true;
      } else if (text.startsWith('{') && text.endsWith('}')) {
        try {
          const val = JSON.parse(text);
          if (typeof val?.exitCode === 'number' && val.exitCode !== 0) isError = true;
          if (typeof val?.exitCode === 'string' && /^-?[1-9]\d*$/.test(val.exitCode.trim())) isError = true;
          if (val?.isError === true) isError = true;
        } catch (_) {}
      } else if (/(?:[\[(]\s*exit\s*(?:code|status)[:\s]+-?[1-9]\d*\s*[\])]|\b(?:command\s+failed(?:\s+with)?|process\s+exited(?:\s+with)?|exited\s+with|failed\s+with)[:\s]+(?:exit\s+)?(?:code|status)[:\s]+-?[1-9]\d*\b|["']?exitCode["']?\s*:\s*["']?-?[1-9]\d*["']?)/i.test(text)) {
        isError = true;
      } else {
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        if (lines.some((l) => /^(?:ToolCallError|Traceback \(most recent|UnhandledPromiseRejection|exit\s*(?:code|status)[:\s]+-?[1-9]\d*$)/i.test(l))) {
          isError = true;
        }
      }
    }
    out.push({
      seq: ev.seq,
      name: String(d.name || 'tool'),
      isError,
      inputChars: measureArgsLen(d.arguments),
      chars: text.length,
      text
    });
  }
  return out;
}

/**
 * True when `event` is a `run_code` tool/result that has BOTH at least one
 * normal (non-error) PTC subcall AND at least one failed PTC subcall.
 * Used to prevent `runStandardAutoPolicies` from whole-discarding the entire
 * `run_code` call so `runPtcAutoPolicies` can discard only the failed subcall(s).
 */
export function isMixedPtcSubcallFailure(session, event) {
  if (!session || !event || event.type !== 'tool/result') return false;
  if (String(getToolName(session, event) || '').toLowerCase() !== 'run_code') return false;
  const subcalls = collectPtcSubcalls(session, event);
  if (subcalls.length < 2) return false;
  const hasFailed = subcalls.some((s) => s.isError);
  const hasSucceeded = subcalls.some((s) => !s.isError);
  return hasFailed && hasSucceeded;
}

function summarizeSubcall(s) {
  const text = String(s.text || '').trim();
  if (!text) return '(empty)';
  try {
    const value = JSON.parse(text);
    if (Array.isArray(value)) return value.length + ' items';
    if (value && typeof value === 'object') {
      const keys = Object.keys(value).slice(0, 8);
      return 'keys: ' + (keys.length ? keys.join(', ') : '(object)');
    }
  } catch (_) {}
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) || '(empty)';
  return first.length > 180 ? first.slice(0, 177) + '...' : first;
}

function buildSubcallTailLines(subcalls, headerLine = '[oswyn PTC 子调用已自动压缩]') {
  const lines = headerLine ? [headerLine] : [];
  for (const s of subcalls) {
    if (s.discarded) {
      lines.push('- ' + s.name + ': [discarded by policy]');
    } else {
      lines.push('- ' + s.name + (s.isError ? ' [error]' : '') + ': ' + summarizeSubcall(s) + ' (' + s.chars + ' chars)');
    }
  }
  return lines.join('\n');
}

function buildContent(meta, subcalls, allDiscarded, minimal = false) {
  if (minimal && allDiscarded) {
    const names = subcalls.filter((s) => s.discarded).map((s) => s.name).join(', ');
    return [{ type: 'text', text: meta + '\n[oswyn PTC 子调用已丢弃: ' + names + ']' }];
  }
  const header = allDiscarded ? '[oswyn PTC 子调用已丢弃]' : '[oswyn PTC 子调用已自动压缩]';
  return [{ type: 'text', text: meta + '\n' + buildSubcallTailLines(subcalls, header) }];
}

function stripFailedSubcallOutputs(orig, failedSubs) {
  let cleaned = String(orig || '');
  let changed = false;

  for (const s of failedSubs) {
    const rawReason = meaningfulFailureLine(s.text || '');
    const reason = rawReason.length > 140 ? rawReason.slice(0, 137) + '...' : rawReason;
    const note = '[oswyn PTC 失败子调用已丢弃: ' + s.name + (reason ? ' — ' + reason : '') + ']';
    const raw = String(s.text || '').trim();
    if (!raw) continue;

    // 1. Direct verbatim substring match
    if (cleaned.includes(raw)) {
      cleaned = cleaned.split(raw).join(note);
      changed = true;
      continue;
    }

    // 2. JSON-escaped substring match (inside JSON.stringify'd run_code output)
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped.length >= 12 && cleaned.includes(jsonEscaped)) {
      const escapedNote = JSON.stringify(note).slice(1, -1);
      cleaned = cleaned.split(jsonEscaped).join(escapedNote);
      changed = true;
      continue;
    }

    // 3. Structured JSON subcall payload (e.g. bash { stderr: { text }, stdout: { text } })
    if (raw.startsWith('{') && raw.endsWith('}')) {
      try {
        const parsed = JSON.parse(raw);
        const candidates = [
          parsed?.stderr?.text,
          parsed?.stdout?.text,
          typeof parsed?.stderr === 'string' ? parsed.stderr : null,
          typeof parsed?.error === 'string' ? parsed.error : null
        ].filter((c) => typeof c === 'string' && c.trim().length >= 20);
        let subMatched = false;
        for (const cand of candidates) {
          const trimmed = cand.trim();
          if (cleaned.includes(trimmed)) {
            cleaned = cleaned.split(trimmed).join(note);
            subMatched = true;
          } else {
            const esc = JSON.stringify(trimmed).slice(1, -1);
            if (cleaned.includes(esc)) {
              cleaned = cleaned.split(esc).join(JSON.stringify(note).slice(1, -1));
              subMatched = true;
            }
          }
        }
        if (subMatched) {
          changed = true;
          continue;
        }
      } catch (_) {}
    }
  }

  return { text: cleaned, changed };
}

function formatPreservedSubcall(s, keepLines, maxChars = 1200) {
  const raw = String(s.text || '').trim();
  if (!raw) return '### ' + s.name + ' (正常保留, 0 chars)\n(empty)';
  const lines = raw.split('\n');
  let body = lines.length > keepLines ? lines.slice(0, keepLines).join('\n') : raw;
  let truncated = lines.length > keepLines;
  if (body.length > maxChars) {
    body = body.slice(0, maxChars);
    truncated = true;
  }
  const suffix = truncated ? '\n... (已截断，原长 ' + s.chars + ' chars)' : '';
  return '### ' + s.name + ' (正常保留, ' + s.chars + ' chars)\n' + body + suffix;
}

function buildSelectiveFailureBody(succeeded, failedSubs, keepLines) {
  const lines = ['[oswyn PTC 部分子调用失败：已仅丢弃失败子调用，保留正常子调用输出]'];
  for (const f of failedSubs) {
    const rawReason = meaningfulFailureLine(f.text || '');
    const reason = rawReason.length > 140 ? rawReason.slice(0, 137) + '...' : rawReason;
    lines.push('- ' + f.name + ' [failed -> discarded]: ' + (reason || 'error') + ' (' + f.chars + ' chars)');
  }
  for (const s of succeeded) {
    lines.push('');
    lines.push(formatPreservedSubcall(s, keepLines, 1200));
  }
  return lines.join('\n');
}

/**
 * Compress or discard one outer `run_code` result based on its PTC subcalls.
 * Reuses `compressOutputOnly` for prefix truncation and `markCallArgsDiscarded`
 * when `allDiscarded === true`.
 */
export function autoCompressPtcSubcalls(session, event, opts = {}) {
  try {
    if (!session || !event || event.type !== 'tool/result') return null;
    if (!isOnSurface(session, event.seq)) return null;
    const orig = getEventText(event);
    if (!orig || hasMeta(orig)) return null;
    if (String(getToolName(session, event) || '').toLowerCase() !== 'run_code') return null;

    const subcalls = collectPtcSubcalls(session, event);
    if (subcalls.length === 0) return null;

    const outerFailed = isFailureResult(event);
    const failedSubs = subcalls.filter((s) => s.isError);
    const succeededSubs = subcalls.filter((s) => !s.isError);
    const isMixedFailure = succeededSubs.length > 0 && failedSubs.length > 0;
    if (outerFailed && !isMixedFailure) return null;

    const discardPatterns = Array.isArray(opts.discardTools) ? opts.discardTools : [];
    const configuredKeepLines = Number(opts.keepLines) > 0 ? Math.trunc(Number(opts.keepLines)) : 30;
    const minChars = Math.max(200, Number(opts.minChars) || 4000);
    const callId = sourceCallId(event);
    const hasPolicyDiscardTool = discardPatterns.length > 0
      && subcalls.some((s) => discardPatterns.some((p) => matchesToolName(p, s.name)));

    // Selective failed-subcall discard for mixed PTC calls:
    // Keep outer `run_code` code arguments and all normal subcalls intact;
    // discard ONLY the failed subcall(s).
    if (opts.discardFailed === true && isMixedFailure && !hasPolicyDiscardTool) {
      const outerThrew = event?.data?.message?.isError === true || /^Error:\s*code run failed/i.test(orig.trim());
      if (outerThrew) {
        const body = buildSelectiveFailureBody(succeededSubs, failedSubs, configuredKeepLines);
        const before = orig.length;
        let guess = body.length + 80;
        let content = null;
        for (let i = 0; i < 8; i += 1) {
          const meta = encodeMeta({ before, after: guess, keep: 0, mode: 'replace', seq: event.seq });
          content = [{ type: 'text', text: meta + '\n' + body }];
          const exact = content[0].text.length;
          if (exact === guess) break;
          guess = exact;
        }
        const after = content[0].text.length;
        const write = appendToolResultReplace(session, event.seq, content);
        if (!write.ok) return null;
        return {
          seq: event.seq,
          mode: 'replace',
          toolName: 'run_code',
          callId,
          before,
          inputChars: 0,
          after,
          keepChars: 0,
          keepLines: null,
          fact: 'PTC selective failure discard (' + failedSubs.length + ' failed discarded, ' + succeededSubs.length + ' preserved)',
          summary: 'PTC 已仅丢弃 ' + failedSubs.length + ' 个失败子调用，保留 ' + succeededSubs.length + ' 个正常子调用输出',
          trigger: 'auto'
        };
      }

      const stripped = stripFailedSubcallOutputs(orig, failedSubs);
      if (stripped.changed) {
        const before = orig.length;
        let guess = stripped.text.length + 80;
        let content = null;
        for (let i = 0; i < 8; i += 1) {
          const meta = encodeMeta({ before, after: guess, keep: 0, mode: 'replace', seq: event.seq });
          content = [{ type: 'text', text: meta + '\n' + stripped.text }];
          const exact = content[0].text.length;
          if (exact === guess) break;
          guess = exact;
        }
        const after = content[0].text.length;
        const write = appendToolResultReplace(session, event.seq, content);
        if (!write.ok) return null;
        return {
          seq: event.seq,
          mode: 'replace',
          toolName: 'run_code',
          callId,
          before,
          inputChars: 0,
          after,
          keepChars: 0,
          keepLines: null,
          fact: 'PTC selective failure discard (' + failedSubs.length + ' failed stripped)',
          summary: 'PTC 已仅丢弃 ' + failedSubs.length + ' 个失败子调用输出，保留正常子调用',
          trigger: 'auto'
        };
      }

      // Outer output did not embed the failed subcall text verbatim; if short, leave untouched
      // so normal subcall output is never lost.
      if (orig.length < minChars) return null;
    }

    for (const s of subcalls) {
      const synthetic = {
        type: 'tool/result',
        seq: s.seq,
        data: {
          message: {
            role: 'tool',
            source: { toolName: s.name, callId: s.name },
            isError: s.isError,
            content: [{ type: 'text', text: s.text }]
          }
        }
      };
      const discardPlan = planAutoDiscard(synthetic, {
        forceTools: discardPatterns,
        forceFailure: opts.discardFailed === true,
        allowErrors: opts.discardFailed === true,
        toolName: s.name,
        inputChars: s.inputChars || 0
      });
      s.discarded = Boolean(discardPlan);
      s.discardPlan = discardPlan;
      if (!s.discarded) {
        s.autoCompressPlan = planAutoCompress(synthetic, {
          minChars: opts.minChars,
          keepLines: configuredKeepLines,
          toolName: s.name
        });
      }
    }

    const discardedCount = subcalls.filter((s) => s.discarded).length;
    if (discardedCount === 0 && orig.length < minChars) return null;

    const protectedPatterns = Array.isArray(opts.protectedTools)
      ? opts.protectedTools
      : (CONFIG_DEFAULTS.autoCompressTieredProtectedTools || []);
    const isProtectedSubcall = (s) => !s.discarded && !s.isError && protectedPatterns.some((p) => matchesToolName(p, s.name));
    const hasProtected = subcalls.some(isProtectedSubcall);
    const hasNoisySubcall = subcalls.some((s) => !isProtectedSubcall(s));
    const protectedOverflowChars = opts.protectedOverflowChars !== undefined
      ? Math.max(0, Number(opts.protectedOverflowChars) || 0)
      : CONFIG_DEFAULTS.autoCompressPtcProtectedOverflowChars;
    const allowProtectedPrefixTruncate = hasProtected && hasNoisySubcall && protectedOverflowChars > 0 && orig.length >= protectedOverflowChars;
    if (hasProtected && !allowProtectedPrefixTruncate) {
      return null;
    }

    const allDiscarded = discardedCount === subcalls.length;

    // Case 1: Compress Output Only via prefix truncation (preserves outer run_code script input)
    if (!allDiscarded && orig.length >= minChars) {
      const tailHeader = allowProtectedPrefixTruncate
        ? '[oswyn PTC 混合超长输出已自动前缀截断]'
        : '[oswyn PTC 子调用已自动压缩]';
      const tailSummary = buildSubcallTailLines(subcalls, tailHeader);
      const truncOut = compressOutputOnly(
        session,
        { seq: event.seq, event },
        {
          mode: 'truncate',
          keepCount: configuredKeepLines,
          keepUnit: 'lines',
          seq: event.seq,
          summary: tailSummary
        },
        { trigger: 'auto' }
      );
      if (truncOut.ok && truncOut.appliedEntry) {
        return {
          ...truncOut.appliedEntry,
          toolName: 'run_code',
          callId,
          fact: '',
          summary: allowProtectedPrefixTruncate
            ? ('保留前 ' + (truncOut.appliedEntry.keepLines ?? configuredKeepLines) + ' 行 · PTC 含受保护子调用的混合超长输出尾部已截断')
            : ('保留前 ' + (truncOut.appliedEntry.keepLines ?? configuredKeepLines) + ' 行 · PTC ' + subcalls.length + ' 个子调用尾部已截断'),
          trigger: 'auto'
        };
      }
    }
    // Never fall through to destructive replace/discard when a protected subcall succeeded.
    if (hasProtected) return null;

    // Case 2: All subcalls discarded (Discard Input + Output) OR partial subcall replace (Compress Output Only)
    const outerInputChars = allDiscarded ? getCallInputChars(session, event, callId) : 0;
    const subcallInputChars = allDiscarded && outerInputChars === 0
      ? subcalls.reduce((sum, s) => sum + (s.inputChars || 0), 0)
      : 0;
    const inputChars = outerInputChars > 0 ? outerInputChars : subcallInputChars;
    const before = orig.length + inputChars;
    let guess = 200;
    let content = null;
    const mode = allDiscarded ? 'discard' : 'replace';

    for (let i = 0; i < 8; i += 1) {
      const meta = encodeMeta({ before, after: guess, keep: 0, mode, seq: event.seq });
      content = buildContent(meta, subcalls, allDiscarded, allDiscarded);
      const exact = content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0);
      if (exact === guess) break;
      guess = exact;
    }
    const after = content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0);
    if (after >= before && !allDiscarded && discardedCount === 0) return null;

    const write = appendToolResultReplace(session, event.seq, content);
    if (!write.ok) return null;
    if (allDiscarded && callId) {
      try { markCallArgsDiscarded(session, callId); } catch (_) {}
    }
    return {
      seq: event.seq,
      mode,
      toolName: 'run_code',
      callId,
      before,
      inputChars,
      after,
      keepChars: 0,
      keepLines: null,
      fact: allDiscarded ? 'PTC subcalls discarded by policy (' + discardedCount + ')' : '',
      summary: allDiscarded ? 'PTC ' + discardedCount + ' 个子调用已丢弃' : 'PTC ' + subcalls.length + ' 个子调用已压缩为结构化摘要',
      trigger: 'auto'
    };
  } catch (_) {
    return null;
  }
}

/**
 * Run PTC envelope auto-compression on seen tool results when no active summary fence was emitted.
 */
export function runPtcAutoPolicies(session, seenResults, resolved, helpers = {}) {
  const applied = [];
  if (resolved.autoCompressPtcSubcalls === false) return applied;
  const { hasFence, protectedTools, logger } = helpers;
  if (hasFence) return applied;

  try {
    for (const latest of seenResults) {
      if (isAutoCompressSkipped(session, latest.seq)) continue;
      const entry = autoCompressPtcSubcalls(session, latest, {
        minChars: resolved.autoCompressMinChars,
        protectedTools,
        protectedOverflowChars: resolved.autoCompressPtcProtectedOverflowChars,
        discardTools: resolved.autoDiscardTools,
        discardFailed: resolved.autoDiscardFailed !== false,
        keepLines: resolved.autoCompressKeepLines
      });
      if (entry) applied.push(entry);
    }
  } catch (err) {
    logger?.debug?.('[dsh-oswyn] PTC auto-compression skipped: ' + String(err).slice(0, 120));
  }
  return applied;
}
