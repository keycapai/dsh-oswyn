    // ─────────────────────────────────────────────────────────────────────────
    // In-conversation decorator (DOM observer)
    // ─────────────────────────────────────────────────────────────────────────

    var BADGE_CLASS = 'dsh-oswyn-inline-badge';
    var PANEL_CLASS = 'dsh-oswyn-inline-panel';
    var GROUP_HINT_CLASS = 'dsh-oswyn-group-hint';
    var STYLE_ID = 'dsh-oswyn-inline-style';
    // Known summary bodies from the live ledger (used to identify oswyn fences
    // even when DSH's CodeToolbar replaces unknown lang tags with "代码块").
    var knownSummaries = {};
    var knownToolSummaries = {};
    var knownReplySummaries = {};
    var replyStatsBySummary = {};

    // ── Sticky fence classification ───────────────────────────────────────────
    // The ledger is polled every 3s and REPLACED wholesale, and DSH's CodeToolbar
    // rewrites unknown fence languages to "代码块". Re-deriving "is this an oswyn
    // fence? reply or tool?" on every sync therefore flips classification mid-flight
    // (an already-folded reply memo gets un-folded and re-folded), which shows up as
    // the reply chip blinking / the message jumping on long, older conversations.
    // Both functions are sticky: once a code body has been identified they never
    // change their mind for that body again within the page lifetime.
    var replyMemoBodies = {};
    var toolMemoBodies = {};

    function memoBodyKey(text) {
      var t = String(text || '').trim();
      return t || '';
    }

    function markReplyMemoBody(text) {
      var k = memoBodyKey(text);
      if (k) replyMemoBodies[k] = true;
      return Boolean(k);
    }

    function markToolMemoBody(text) {
      var k = memoBodyKey(text);
      if (k) toolMemoBodies[k] = true;
      return Boolean(k);
    }

    // true / false once known, null when the body has never been classified.
    function knownMemoKind(text) {
      var k = memoBodyKey(text);
      if (!k) return null;
      if (replyMemoBodies[k]) return true;
      if (toolMemoBodies[k]) return false;
      return null;
    }

    function addDetailRow(dl, label, value) {
      var dt = document.createElement('dt');
      dt.textContent = label;
      var dd = document.createElement('dd');
      dd.textContent = value;
      dl.appendChild(dt);
      dl.appendChild(dd);
    }

    function buildBadge(meta) {
      // meta: { before, after, keep, keepLines, keepChars, mode, seq, summary, pruneCall }
      var before = meta.before;
      var after = meta.after;
      var keep = meta.keep || 0;
      var keepLines = meta.keepLines || 0;
      var keepChars = meta.keepChars || keep;
      var mode = meta.mode || 'truncate';
      var pct = ratioPct(before, after);
      var trigger = String(meta.trigger || 'agent').toLowerCase();
      var triggerTone = (trigger === 'auto' || trigger === 'autonomous' || trigger === 'auto-compress') ? 'auto' : 'agent';

      // Root is a <span> acting as a toggle button (role=button). It contains a tiny
      // caption "压缩" plus the compact before→after; a hidden child panel expands.
      var badge = document.createElement('span');
      badge.className = BADGE_CLASS;
      badge.setAttribute('data-dsh-oswyn-badge', 'true');
      badge.setAttribute('data-tone', triggerTone);
      badge.setAttribute('data-mode', mode);
      badge.setAttribute('role', 'button');
      badge.setAttribute('tabindex', '0');
      badge.setAttribute('aria-expanded', 'false');
      badge.setAttribute('title', (meta.toolName || 'tool') + ' · ' + formatNumber(before) + '→' + formatNumber(after) + ' 字符 · 减少 ' + pct + '%');

      var cap = document.createElement('span');
      cap.setAttribute('data-dsh-oswyn-cap', 'true');
      cap.textContent = mode === 'discard' ? '丢弃' : (mode === 'prune-call' ? '瘦身' : '压缩');
      badge.appendChild(cap);

      var sep = document.createElement('span');
      sep.setAttribute('data-dsh-oswyn-sep', 'true');
      sep.textContent = ' ';
      badge.appendChild(sep);

      // Compact visible figure: e.g. "2.4K→350 -85%"
      var fig = document.createElement('span');
      fig.setAttribute('data-dsh-oswyn-fig', 'true');
      fig.textContent = compactChars(before) + '→' + compactChars(after) + (pct > 0 ? ' -' + pct + '%' : '');
      badge.appendChild(fig);

      // Expandable detail panel styled with DSH's native popover classes (plus fallback).
      var statUi = getStatDialogUi();
      var panel = document.createElement('div');
      panel.className = statUi.panel + ' ' + PANEL_CLASS;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('data-dsh-oswyn-panel', 'true');
      panel.setAttribute('aria-hidden', 'true');
      panel.style.setProperty('display', 'none');

      var keepNote;
      if (mode === 'truncate') {
        if (keepLines > 0) {
          keepNote = '保留前 ' + keepLines + ' 行' + (keepChars > 0 ? '（' + keepChars + ' chars，前缀缓存命中）' : '（前缀缓存命中）');
        } else if (keepChars > 0) {
          keepNote = '保留前 ' + keepChars + ' 字符（前缀缓存命中）';
        } else if (keep > 0) {
          keepNote = '保留前 ' + keep + ' 字符（前缀缓存命中）';
        } else {
          keepNote = '保留前缀 0 字节起原样内容';
        }
      } else if (mode === 'replace') {
        keepNote = '无（全量替换为提炼事实）';
      } else if (mode === 'discard') {
        keepNote = '无（整段已丢弃，仅留结论）';
      } else if (mode === 'prune-call') {
        keepNote = '仅折叠超长调用参数';
      } else {
        keepNote = keep > 0 ? ('保留前 ' + keep + ' 行（前缀缓存命中）') : '保留前缀 0 字节起原样内容';
      }

      var savedChars = Math.max(0, before - after);
      var savedTokens = Math.round(savedChars / 3.5);
      var remainPct = before > 0 ? Math.max(0, Math.min(100, Math.round((after / before) * 100))) : 0;
      var toolLabel = String(meta.toolName || 'tool');
      if (meta.seq !== undefined && meta.seq !== null && meta.seq !== '') toolLabel += ' · seq ' + meta.seq;
      var beforeDetail = formatBytes(before) + '（' + formatNumber(before) + ' 字符' + (meta.inputChars > 0 ? ('，含调用输入 ' + formatNumber(meta.inputChars) + ' 字符') : '') + '）';
      var afterDetail = formatBytes(after) + '（' + formatNumber(after) + ' 字符）';

      var title = document.createElement('div');
      title.className = statUi.title;
      var lab = document.createElement('span');
      lab.className = statUi.titleLabel;
      lab.textContent = toolLabel;
      var val = document.createElement('span');
      val.className = statUi.titleValue;
      val.textContent = pct > 0 ? ('−' + pct + '%') : modeLabel(mode);
      title.appendChild(lab);
      title.appendChild(val);
      panel.appendChild(title);

      var rule = document.createElement('div');
      rule.className = statUi.titleRule;
      rule.setAttribute('aria-hidden', 'true');
      panel.appendChild(rule);

      // Visual before→after chart. Kept as a real element (data-dsh-oswyn-chart) so
      // the panel always answers "how much did this cost before vs after" at a glance,
      // and so the tool identity stays readable without opening the summary row.
      var chartBox = document.createElement('div');
      chartBox.setAttribute('data-dsh-oswyn-chart', 'true');
      chartBox.setAttribute('data-dsh-oswyn-tool', toolLabel);
      chartBox.style.setProperty('padding', '6px 8px');
      chartBox.style.setProperty('border-radius', '6px');
      chartBox.style.setProperty('margin-bottom', '6px');

      var metricTop = document.createElement('div');
      metricTop.style.setProperty('font-weight', '600');
      metricTop.style.setProperty('font-size', '12px');
      metricTop.textContent = '减少 ' + (pct > 0 ? pct : 0) + '% · 节省 ' + formatNumber(savedChars) + ' 字符 (≈' + formatNumber(savedTokens) + ' tok)';
      chartBox.appendChild(metricTop);

      var track = document.createElement('div');
      track.style.setProperty('height', '8px');
      track.style.setProperty('border-radius', '4px');
      track.style.setProperty('overflow', 'hidden');
      track.style.setProperty('display', 'flex');
      track.style.setProperty('margin', '6px 0');
      var fillAfter = document.createElement('div');
      fillAfter.style.setProperty('width', remainPct + '%');
      fillAfter.style.setProperty('height', '100%');
      track.appendChild(fillAfter);
      chartBox.appendChild(track);

      var legend = document.createElement('div');
      legend.style.setProperty('font-size', '11px');
      var legBefore = document.createElement('div');
      legBefore.textContent = '压缩前：' + beforeDetail;
      var legAfter = document.createElement('div');
      legAfter.textContent = '压缩后：' + afterDetail;
      legend.appendChild(legBefore);
      legend.appendChild(legAfter);
      chartBox.appendChild(legend);
      panel.appendChild(chartBox);

      var dl = document.createElement('dl');
      dl.className = statUi.details;
      addDetailRow(dl, '工具', toolLabel);
      addDetailRow(dl, '策略', (triggerTone === 'auto' ? '自动' : '主动') + ' · ' + modeLabel(mode));
      addDetailRow(dl, '减少', (pct > 0 ? (pct + '%') : '0%') + ' · 节省 ' + formatNumber(savedChars) + ' 字符 (≈' + formatNumber(savedTokens) + ' tok)');
      addDetailRow(dl, '压缩前', beforeDetail);
      addDetailRow(dl, '压缩后', afterDetail);
      addDetailRow(dl, '保留', keepNote);
      if (meta.pruneCall) addDetailRow(dl, '参数', '已折叠超长调用参数 (prune-call)');
      if (meta.summary) addDetailRow(dl, '摘要', String(meta.summary).slice(0, 240));
      panel.appendChild(dl);

      // Panel is a child of the badge (so it lives with the row) but positioned
      // fixed with coordinates computed on open — this escapes row overflow clipping.
      badge.appendChild(panel);

      var ownerId = 'ow' + Math.random().toString(36).slice(2, 9);
      badge.setAttribute('data-dsh-oswyn-owner', ownerId);
      panel.setAttribute('data-dsh-oswyn-owner', ownerId);
      var openPanel = function () {
        try {
          if (typeof document !== 'undefined' && panel.parentNode !== document.body && document.body) {
            document.body.appendChild(panel);
          }
          panel.style.setProperty('display', 'block');
          var rect = badge.getBoundingClientRect ? badge.getBoundingClientRect() : null;
          var vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
          var vw = (typeof window !== 'undefined' && window.innerWidth) || 1200;
          var w = panel.offsetWidth || 300;
          var h = panel.offsetHeight || 200;
          var top = rect ? ((rect.bottom + h + 16 <= vh || rect.top < h + 16) ? Math.min(rect.bottom + 6, vh - h - 8) : Math.max(8, rect.top - h - 6)) : 120;
          var left = rect ? Math.max(8, Math.min(rect.left, vw - w - 8)) : 60;
          panel.style.setProperty('top', Math.max(8, top) + 'px');
          panel.style.setProperty('left', left + 'px');
        } catch (_) {}
        badge.setAttribute('data-open', 'true');
        badge.setAttribute('aria-expanded', 'true');
        panel.setAttribute('aria-hidden', 'false');
      };
      var closePanel = function () {
        try { panel.style.setProperty('display', 'none'); } catch (_) {}
        if (panel.parentNode && panel.parentNode === document.body) { try { panel.parentNode.removeChild(panel); } catch (_) {} }
        badge.setAttribute('data-open', 'false');
        badge.setAttribute('aria-expanded', 'false');
        panel.setAttribute('aria-hidden', 'true');
      };
      var toggle = function () {
        if (badge.getAttribute('data-open') === 'true') closePanel(); else openPanel();
      };
      // Global dismissal: pointerdown anywhere outside the badge/panel, Escape, or scroll.
      try {
        if (typeof document !== 'undefined' && !window.__oswynPanelCloser) {
          window.__oswynPanelCloser = true;
          var closer = function (ev) {
            var t = ev && ev.target;
            var panels = document.querySelectorAll('.' + PANEL_CLASS);
            for (var i = 0; i < panels.length; i++) {
              var p = panels[i];
              if (!p || p.style.display === 'none') continue;
              if (t && p.contains && p.contains(t)) continue;
              if (t && t.closest && t.closest('.' + BADGE_CLASS)) continue;
              p.style.setProperty('display', 'none');
              var ownerId = p.getAttribute('data-dsh-oswyn-owner');
              if (ownerId) {
                var b = document.querySelector('[data-dsh-oswyn-owner="' + ownerId + '"]');
                if (b && b !== p) { b.setAttribute('data-open', 'false'); b.setAttribute('aria-expanded', 'false'); }
              }
            }
          };
          document.addEventListener('pointerdown', closer, true);
          document.addEventListener('keydown', function (ev) { if (ev && ev.key === 'Escape') closer({ target: null }); }, true);
          window.addEventListener('scroll', function () { closer({ target: null }); }, true);
        }
      } catch (_) {}
      try {
        badge.addEventListener('click', function (e) { if (e && typeof e.preventDefault === 'function') e.preventDefault(); if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); toggle(); });
        badge.addEventListener('keydown', function (e) { if (e && (e.key === 'Enter' || e.key === ' ')) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); toggle(); } });
      } catch (_) {}

      return badge;
    }

    // Return the row's OWN disclosure header (not one belonging to a nested
    // subcall). Supports both standard tool rows (div[data-tool][data-state]) and
    // new-version collapsible PTC wrapper cards ([data-chat-call-id] whose outer
    // header stays mounted even when the inner #源代码 / subcalls body is collapsed).
    var DISCLOSURE_HEADER_SEL = '[data-disclosure-row], [data-disclosure-header]';
    var WRAPPER_HEADER_SEL = '[data-disclosure-row], [data-disclosure-header], button[aria-expanded], [role="button"][aria-expanded], button';
    var TOOL_ROW_OWNER_SEL = 'div[data-tool], [data-tool][data-state], div[data-sample="bash"][data-state], div[data-variant][data-state]';

    function isBadgeSubtree(el) {
      return Boolean(el && el.closest && el.closest('.' + BADGE_CLASS + ', .' + PANEL_CLASS));
    }

    // Find an outer header owned directly by a [data-chat-call-id] wrapper card
    // (sits OUTSIDE any descendant [data-tool] and any nested [data-chat-call-id]).
    function outerCallWrapperHeader(callEl) {
      if (!callEl || !callEl.hasAttribute || !callEl.hasAttribute('data-chat-call-id')) return null;
      if (callEl.hasAttribute('data-tool') && callEl.hasAttribute('data-state')) return null;
      try {
        var cid = callEl.getAttribute('data-chat-call-id');
        var cands = callEl.querySelectorAll ? callEl.querySelectorAll(WRAPPER_HEADER_SEL) : [];
        for (var i = 0; i < cands.length; i++) {
          var h = cands[i];
          if (isBadgeSubtree(h)) continue;
          var closestCall = h.closest ? h.closest('[data-chat-call-id]') : null;
          if (closestCall && closestCall !== callEl && closestCall.getAttribute('data-chat-call-id') !== cid) continue;
          var closestTool = h.closest ? h.closest(TOOL_ROW_OWNER_SEL) : null;
          if (closestTool && closestTool !== callEl) continue;
          return h;
        }
      } catch (_) {}
      return null;
    }

    function ownDisclosureRow(row) {
      try {
        if (row && row.hasAttribute && row.hasAttribute('data-chat-call-id') && !(row.hasAttribute('data-tool') && row.hasAttribute('data-state'))) {
          var wrapHdr = outerCallWrapperHeader(row);
          if (wrapHdr) return wrapHdr;
        }
        var headers = row.querySelectorAll ? row.querySelectorAll(DISCLOSURE_HEADER_SEL) : [];
        for (var i = 0; i < headers.length; i++) {
          if (isBadgeSubtree(headers[i])) continue;
          var owner = headers[i].closest ? headers[i].closest(TOOL_ROW_OWNER_SEL) : null;
          if (owner === row) return headers[i];
        }
        if (headers[0] && !isBadgeSubtree(headers[0])) return headers[0];
        var btn = row.querySelector ? row.querySelector('button[aria-expanded], [role="button"][aria-expanded]') : null;
        if (btn && !isBadgeSubtree(btn)) {
          var bOwner = btn.closest ? btn.closest(TOOL_ROW_OWNER_SEL) : null;
          if (!bOwner || bOwner === row) return btn;
        }
        return null;
      } catch (_) {
        try { return row.querySelector(DISCLOSURE_HEADER_SEL); } catch (__) { return null; }
      }
    }

    function findAnchor(row) {
      // Insert directly into the disclosure header flex row, immediately after
      // the title/summary text (never pushed to the far right edge).
      var headerRow = ownDisclosureRow(row);
      if (headerRow) {
        var before = null;
        try {
          // If the header ends with a right-side chevron/toggle icon, place the
          // badge immediately before it so it stays glued to the text.
          var kids = headerRow.children || [];
          if (kids.length >= 2) {
            var last = kids[kids.length - 1];
            var lastCls = last && last.className && last.className.baseVal !== undefined ? last.className.baseVal : String((last && last.className) || '');
            if (last && !last.hasAttribute('data-dsh-oswyn-badge') && (/chevron|arrow|caret|toggle/i.test(lastCls) || (last.tagName || '').toUpperCase() === 'SVG')) {
              before = last;
            }
          }
        } catch (_) {}
        return { parent: headerRow, before: before };
      }
      return { parent: row, before: null };
    }

    // Text that belongs to this row itself, excluding text of nested tool-call
    // subtrees (PTC subcalls). Used so a parent run_code row never parses an
    // [oswyn-meta:] marker that belongs to one of its children.
    function ownText(row) {
      try {
        var id = callIdOfRow(row);
        var out = '';
        var walk = function (node) {
          if (!node) return;
          if (node.nodeType === 3) { out += node.nodeValue || ''; return; }
          if (node.nodeType !== 1) return;
          if (node !== row) {
            var cid = node.getAttribute && node.getAttribute('data-chat-call-id');
            if (cid && cid !== id) return; // skip nested tool-call subtree
          }
          var kids = node.childNodes || [];
          for (var i = 0; i < kids.length; i++) walk(kids[i]);
        };
        walk(row);
        return out || row.textContent || '';
      } catch (_) {
        return row.textContent || '';
      }
    }

    function placeBadge(row, badge) {
      var a = findAnchor(row);
      if (!a || !a.parent) return;
      try { a.parent.setAttribute('data-dsh-oswyn-has-badge', 'true'); } catch (_) {}
      if (a.before) a.parent.insertBefore(badge, a.before);
      else a.parent.appendChild(badge);
    }

    var FOLD_CHIP_CLASS = 'dsh-oswyn-fold-chip';

    function prevSiblingOf(el) {
      if (!el) return null;
      if (el.previousElementSibling !== undefined) return el.previousElementSibling;
      if (el.parentNode && Array.isArray(el.parentNode.children)) {
        var idx = el.parentNode.children.indexOf(el);
        return idx > 0 ? el.parentNode.children[idx - 1] : null;
