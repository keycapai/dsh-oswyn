import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BADGE = 'dsh-oswyn-inline-badge';

class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.parentNode = null; this._cls = new Set(); const self = this; this.classList = { contains: (c) => self._cls.has(c), add: (c) => self._cls.add(c), remove: (c) => self._cls.delete(c), has: (c) => self._cls.has(c) }; this._text = ''; this._listeners = {}; this.style = { display: '', _p: {}, setProperty(k, v) { this._p[k] = v; if (k === 'display') this.display = v; }, removeProperty(k) { delete this._p[k]; if (k === 'display') this.display = ''; }, getPropertyValue(k) { return this._p[k] || ''; } }; }
  set className(v) { this._cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this._cls].join(' '); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this.className = v; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  insertBefore(n, ref) { n.parentNode = this; const i = this.children.indexOf(ref); if (i < 0) this.children.push(n); else this.children.splice(i, 0, n); return n; }
  remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); } }
  get nextElementSibling() { if (!this.parentNode) return null; const i = this.parentNode.children.indexOf(this); return this.parentNode.children[i + 1] || null; }
  get nextSibling() { return this.nextElementSibling; }
  get parentElement() { return this.parentNode; }
  get textContent() { let t = this._text; for (const c of this.children) t += c.textContent; return t; }
  set textContent(v) { this._text = String(v); this.children = []; }
  set innerHTML(_v) {}
  set innerText(v) { this._text = String(v); }
  addEventListener(type, fn) { (this._listeners[type] || (this._listeners[type] = [])).push(fn); }
  querySelectorAll(sel) { const out = []; walkAll(this, (n) => { if (n !== this && matchSel(n, sel)) out.push(n); }); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) { let n = this; while (n) { if (matchSel(n, sel)) return n; n = n.parentNode; } return null; }
}
function walkAll(n, cb) { for (const c of n.children) { cb(c); walkAll(c, cb); } }
const SIMPLE = /(^[a-zA-Z0-9]+)|(\[[^\]]+\])|(\.[a-zA-Z0-9_-]+)/g;
function matchSimple(n, compound) {
  const parts = compound.match(SIMPLE) || [];
  if (!parts.length) return false;
  for (const p of parts) {
    if (p[0] === '[') { const body = p.slice(1, -1); const eq = body.indexOf('='); const k = eq < 0 ? body : body.slice(0, eq); const v = eq < 0 ? null : body.slice(eq + 1).replace(/^["']|["']$/g, ''); if (!(k in n.attrs)) return false; if (v !== null && n.attrs[k] !== v) return false; }
    else if (p[0] === '.') { if (!n._cls.has(p.slice(1))) return false; }
    else { if (n.tagName !== p.toUpperCase()) return false; }
  }
  return true;
}
function matchSel(n, sel) {
  for (const g of sel.split(',').map((s) => s.trim())) {
    if (/\s|>|:/.test(g)) {
      const toks = g.replace(/>/g, ' ').split(/\s+/).filter(Boolean);
      const last = toks[toks.length - 1];
      if (last.includes(':has')) { const m = last.match(/:has\(([^)]*)\)/); if (m && n.querySelectorAll(m[1]).length) return true; continue; }
      if (last === '*') return true;
      if (matchSimple(n, last)) return true;
    } else if (matchSimple(n, g)) return true;
  }
  return false;
}

function makeDoc() {
  const doc = {
    head: new El('head'), body: new El('body'), documentElement: new El('html'),
    createElement(t) { return new El(t); },
    getElementById(id) { let f = null; walkAll(this.documentElement, (n) => { if (!f && n.attrs.id === id) f = n; }); walkAll(this.head, (n) => { if (!f && n.attrs.id === id) f = n; }); return f; },
    querySelector(sel) { let f = null; walkAll(this.body, (n) => { if (!f && matchSel(n, sel)) f = n; }); return f; },
    querySelectorAll(sel) { const o = []; walkAll(this.body, (n) => { if (matchSel(n, sel)) o.push(n); }); return o; }
  };
  return doc;
}

function loadClient(doc, fetchData) {
  const win = { __ModuleLoader__: { load(e) { win._entry = e; } }, requestAnimationFrame: (cb) => setTimeout(cb, 0), cancelAnimationFrame: () => {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {} };
  const sandbox = {
    window: win, document: doc,
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(fetchData || { ok: true, config: { hideReplySummaryInUi: true }, sessions: [] }) }),
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8');
  vm.runInContext(src, sandbox);
  const req = createRequire(path.join(__dirname, 'x.js'));
  const fakeRequire = (id) => {
    if (id === 'react') return req('react');
    if (id.includes('dsh-client-ui-primitives')) return {};
    return {};
  };
  return win._entry.factory(fakeRequire);
}

function findAll(root, cls) { const o = []; (function w(n) { for (const c of n.children) { if (c._cls.has(cls)) o.push(c); w(c); } })(root); return o; }

test('Client DOM: badges attach ONLY to leaf tool rows with REAL per-row before→after; process-group header never badged', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const groupHeader = new El('button'); groupHeader._cls.add('grp_title'); group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);
  function mk(tool, before, after, keep) {
    const row = new El('div'); row.setAttribute('data-tool', tool); row.setAttribute('data-variant', 'bash'); row.setAttribute('data-state', 'done');
    const d = new El('div'); d.setAttribute('data-disclosure-row', 'true');
    const t = new El('span'); t._cls.add('Xhh_title'); t._text = tool + ' command'; d.appendChild(t); row.appendChild(d);
    const rt = new El('span'); rt._text = '[oswyn-meta: before=' + before + ' after=' + after + ' keep=' + keep + ' mode=truncate]'; row.appendChild(rt);
    return row;
  }
  const row1 = mk('run_code', 2400, 350, 5);
  const row2 = mk('glob', 100000, 200, 0);
  pbody.appendChild(row1); pbody.appendChild(row2); doc.body.appendChild(group);

  assert.equal(doc.querySelectorAll('div[data-tool]').length, 2);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));

  const total = findAll(doc.body, BADGE).length;
  const groupBadges = findAll(groupHeader, BADGE).length;
  const b1 = findAll(row1, BADGE).map((b) => b.textContent);
  const b2 = findAll(row2, BADGE).map((b) => b.textContent);

  assert.equal(groupBadges, 0, 'process-group header must NEVER be badged');
  assert.equal(total, 2, 'exactly one badge per leaf tool row');
  assert.match(b1[0], /2\.4K/);
  assert.match(b1[0], /350/);
  assert.match(b1[0], /-85%/);
  assert.match(b1[0], /2\.4K→350/, 'row1 compact figure 2.4K→350');
  assert.match(b2[0], /100\.0K→200/, 'row2 compact figure 100.0K→200');
  assert.match(b2[0], /-99%/, 'second row must show its own distinct ratio (no hardcoded 86%)');
  assert.ok(!/86%/.test(b1[0]) && !/86%/.test(b2[0]), 'no fake 86%');
  assert.equal(row1.querySelector('.dsh-oswyn-inline-badge').getAttribute('data-tone'), 'agent', 'marker-only badge is an agent/manual compression tone');

  // Expandable panel must exist on each badge and carry 压缩前/压缩后 detail.
  const panel1 = row1.querySelector('.dsh-oswyn-inline-panel');
  assert.ok(panel1, 'row1 badge must contain an expandable detail panel');
  const pt = panel1.textContent;
  assert.match(pt, /压缩前/, 'panel lists 压缩前');
  assert.match(pt, /压缩后/, 'panel lists 压缩后');
  assert.match(pt, /2\.4 KB|2,400/, 'panel shows real before size');
  assert.match(pt, /350/, 'panel shows real after size');
  assert.match(pt, /减少/, 'panel shows reduction');
  assert.match(pt, /工具/, 'panel shows tool identity');
  assert.match(pt, /节省/, 'panel shows saved chars/tokens');
  assert.ok(!/召回/.test(pt), 'panel must not show recall wording');
  assert.ok(row2.querySelector('.dsh-oswyn-inline-panel'), 'row2 badge also expandable');

  // No scissors / no "OSWYN 精炼" strip text anywhere in the decorated DOM.
  const allText = doc.body.textContent;
  assert.ok(!/[\u2702\u2704\u2700-\u27BF\uFE0F]/.test(allText), 'no scissor/misc-symbol emoji in DOM');
  assert.ok(!/OSWYN\s*精炼/.test(allText), 'no "OSWYN 精炼" strip text');
});

test('Client DOM: a leaf row with NO distill data shows NOTHING (never fake)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true');
  const row = new El('div'); row.setAttribute('data-tool', 'read'); row.setAttribute('data-variant', 'read'); row.setAttribute('data-state', 'done');
  const d = new El('div'); d.setAttribute('data-disclosure-row', 'true');
  const t = new El('span'); t._cls.add('Xhh_title'); t._text = 'read file'; d.appendChild(t); row.appendChild(d);
  row.appendChild(new El('span')); // no oswyn-meta, no history
  pbody.appendChild(row); doc.body.appendChild(pbody);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(findAll(row, BADGE).length, 0, 'un-distilled row must have no badge');
});


test('Client DOM: compression attachment is an expandable disclosure (panel hidden by default, aria controls)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const row = new El('div'); row.setAttribute('data-tool', 'bash'); row.setAttribute('data-variant', 'bash'); row.setAttribute('data-state', 'done');
  const d = new El('div'); d.setAttribute('data-disclosure-row', 'true');
  const t = new El('span'); t._cls.add('Xhh_title'); t._text = 'bash command'; d.appendChild(t); row.appendChild(d);
  const rt = new El('span'); rt._text = '[oswyn-meta: before=2400 after=350 keep=5 mode=truncate seq=12]'; row.appendChild(rt);
  doc.body.appendChild(row);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 450));

  const badge = row.querySelector('.dsh-oswyn-inline-badge');
  assert.ok(badge, 'leaf row decorated');
  assert.equal(findAll(row, 'dsh-oswyn-inline-badge').length, 1, 'exactly one attachment');
  const fig = badge.querySelector('[data-dsh-oswyn-fig]');
  assert.ok(fig && /2\.4K→350 -85%/.test(fig.textContent), 'figure reads real numbers incl seq marker');

  const panel = badge.querySelector('.dsh-oswyn-inline-panel');
  assert.ok(panel, 'panel exists');
  assert.equal(badge.getAttribute('aria-expanded'), 'false', 'collapsed by default');
  assert.equal(badge.getAttribute('role'), 'button', 'badge is a role=button disclosure');
  assert.equal(panel.getAttribute('aria-hidden'), 'true', 'panel aria-hidden when collapsed');
  assert.match(panel.textContent, /压缩前/, 'panel carries 压缩前 detail');
  assert.match(panel.textContent, /压缩后/, 'panel carries 压缩后 detail');
});
test('Client DOM: process-group header shows ITS OWN aggregate (本组 N 项, real tokens), not a session-wide number', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const groupHeader = new El('button'); group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);
  function mk(tool, before, after) {
    const row = new El('div'); row.setAttribute('data-tool', tool); row.setAttribute('data-state', 'done');
    const d = new El('div'); d.setAttribute('data-disclosure-row', 'true');
    const t = new El('span'); t._cls.add('Xhh_title'); t._text = tool; d.appendChild(t); row.appendChild(d);
    const rt = new El('span'); rt._text = '[oswyn-meta: before=' + before + ' after=' + after + ' keep=10 mode=truncate]'; row.appendChild(rt);
    return row;
  }
  pbody.appendChild(mk('run_code', 1000, 200));
  pbody.appendChild(mk('bash', 2000, 500));
  doc.body.appendChild(group);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  const hint = groupHeader.querySelector('.dsh-oswyn-group-hint');
  assert.ok(hint, 'group header has an aggregate hint');
  // New header answers three questions: how many calls, how many compressed,
  // and the real before→after character totals.
  assert.match(hint.textContent, /本组 2 次调用 · 压缩 2 次/, 'shows total calls AND compressed count');
  assert.match(hint.textContent, /3,000→700 字符/, 'shows real before→after character totals');
  // sum before = 3000, after = 700 => saved 2300, pct floor(2300/3000*100)=76
  assert.match(hint.textContent, /-76%/, 'group pct from its own rows');
  assert.match(hint.textContent, /2,300|2300/, 'group saved chars from its own rows');
  assert.ok(!/5,313|5313/.test(hint.textContent), 'must NOT show a session-wide constant');
});

test('Client DOM: a leaf row with data-tool but NO marker gets NO badge (never fake via unknown history)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true');
  const row = new El('div'); row.setAttribute('data-tool', 'read'); row.setAttribute('data-state', 'done');
  const d = new El('div'); d.setAttribute('data-disclosure-row', 'true');
  const t = new El('span'); t._cls.add('Xhh_title'); t._text = 'read'; d.appendChild(t); row.appendChild(d);
  row.appendChild(new El('span'));
  pbody.appendChild(row); doc.body.appendChild(pbody);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(findAll(row, BADGE).length, 0, 'no marker + no history => no badge');
});
test('Client DOM: reply fence is FOLDED into a 已压缩 chip (not fully hidden) and chip toggles visibility', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  // A code block whose <code data-lang="dsh-reply-summary"> holds the memo.
  const wrap = new El('div'); wrap._cls.add('code-block');
  const pre = new El('pre');
  const code = new El('code'); code.setAttribute('data-lang', 'dsh-reply-summary');
  code._text = '- memo of the reply'; pre.appendChild(code); wrap.appendChild(pre);
  doc.body.appendChild(wrap);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  const chip = doc.querySelector('.dsh-oswyn-fold-chip');
  assert.ok(chip, 'a 已压缩 chip is inserted');
  assert.match(chip.textContent, /已压缩/, 'chip says 已压缩');
  // The block is collapsed by default (display none set via style shim recorded by class attr).
  assert.equal(wrap.getAttribute('data-oswyn-folded'), '1', 'block marked folded');
  assert.equal(wrap.getAttribute('data-oswyn-open'), '0', 'collapsed by default');
});
test('Client DOM: folded reply chip opens a memo POPOVER on click and never reveals the raw fence', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const wrap = new El('div'); wrap._cls.add('code-block');
  const pre = new El('pre');
  const code = new El('code'); code.setAttribute('data-lang', 'dsh-reply-summary');
  code._text = '- memo'; pre.appendChild(code); wrap.appendChild(pre);
  doc.body.appendChild(wrap);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));
  const chip = doc.querySelector('.dsh-oswyn-fold-chip');
  assert.ok(chip, 'chip exists');
  assert.equal(wrap.style.display, 'none', 'collapsed by default');
  (chip._listeners.click || []).forEach((fn) => fn({ stopPropagation() {} }));
  assert.equal(doc.querySelectorAll('[data-oswyn-detail]').length, 1, 'click opens the memo popover');
  assert.equal(wrap.style.display, 'none', 'raw fence stays collapsed behind the popover');
  assert.equal(wrap.getAttribute('data-oswyn-open'), '0', 'block is never expanded inline');
  // A later sync pass must not close the popover or reveal the block.
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(wrap.style.display, 'none', 'still collapsed after re-sync');
});
test('Client DOM: ordinary user-facing content is NEVER folded (no fence language)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  // (a) a normal code block starting with "replace ..." (old heuristic would fold it)
  const b1 = new El('div'); b1._cls.add('code-block');
  const c1 = new El('code'); c1.setAttribute('data-lang', 'bash'); c1._text = 'replace all foo with bar'; b1.appendChild(c1);
  doc.body.appendChild(b1);
  // (b) a normal prose paragraph
  const p = new El('div'); p._cls.add('prose'); p._text = 'Here is the explanation for you.'; doc.body.appendChild(p);
  // (c) a normal code block with no data-lang
  const b2 = new El('div'); b2._cls.add('code-block');
  const c2 = new El('code'); c2._text = 'truncate keep 20 lines'; b2.appendChild(c2);
  doc.body.appendChild(b2);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 0, 'no fold chip for ordinary content');
  assert.equal(b1.getAttribute('data-oswyn-folded'), null, 'prose-replace code block untouched');
  assert.equal(b2.getAttribute('data-oswyn-folded'), null, 'directive-looking code block without fence lang untouched');
  assert.notEqual(b1.style.display, 'none', 'user code block stays visible');
  assert.notEqual(b2.style.display, 'none', 'other code block stays visible');
});

test('Client DOM: real md-code-block + data-code-block-banner infostring is folded', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const wrap = new El('div'); wrap._cls.add('md-code-block');
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = 'dsh-reply-summary'; banner.appendChild(info);
  wrap.appendChild(banner);
  const pre = new El('pre'); const code = new El('code'); code._text = '- memo body'; pre.appendChild(code); wrap.appendChild(pre);
  doc.body.appendChild(wrap);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));

  assert.ok(doc.querySelector('.dsh-oswyn-fold-chip'), 'a fold chip is rendered for the real renderer structure');
  assert.equal(wrap.getAttribute('data-oswyn-folded'), '1');
  assert.equal(wrap.style.display, 'none', 'real fence block is hidden by default');
});

test('Client DOM: client activation does not hard-require configForms', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  assert.deepEqual(Array.from(mod.inject), ['slots'], 'only slots is a hard dependency');
  const ctx = { effect(fn) { return fn(); }, get() { return undefined; }, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.documentElement.getAttribute('data-oswyn-client-applied'), '1', 'decorator half applies even when settings service is absent');
});

test('Client DOM: PTC run_code container row gets its own compression badge (nested subcall rows must not hide it)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const groupHeader = new El('button'); group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);

  // Outer PTC run_code row: owns the compressed tool result and contains the
  // inner tool calls it executed.
  const outerWrap = new El('div'); outerWrap.setAttribute('data-chat-call-id', 'call_outer');
  const outer = new El('div'); outer.setAttribute('data-tool', 'run_code'); outer.setAttribute('data-state', 'done');
  const outerHeader = new El('div'); outerHeader.setAttribute('data-disclosure-row', 'true');
  const outerTitle = new El('span'); outerTitle._text = '代码 · Check stats'; outerHeader.appendChild(outerTitle); outer.appendChild(outerHeader);
  const outerOutput = new El('span'); outerOutput._text = '[oswyn-meta: before=5000 after=200 keep=0 mode=replace seq=10]\n[oswyn 输出已压缩 · 原文 tool_result_recall 可召回]\n- stats ok'; outer.appendChild(outerOutput);
  outerWrap.appendChild(outer);

  // Nested PTC subcall row (not compressed).
  const innerWrap = new El('div'); innerWrap.setAttribute('data-chat-call-id', 'call_outer:ptc:1');
  const inner = new El('div'); inner.setAttribute('data-tool', 'oswyn_stats'); inner.setAttribute('data-state', 'done');
  const innerHeader = new El('div'); innerHeader.setAttribute('data-disclosure-row', 'true');
  const innerTitle = new El('span'); innerTitle._text = '工具调用 · oswyn_stats'; innerHeader.appendChild(innerTitle); inner.appendChild(innerHeader);
  innerWrap.appendChild(inner);
  outer.appendChild(innerWrap);
  pbody.appendChild(outerWrap); doc.body.appendChild(group);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const outerBadges = findAll(outerHeader, BADGE).map((b) => b.textContent);
  const innerBadges = findAll(innerHeader, BADGE).map((b) => b.textContent);
  assert.equal(outerBadges.length, 1, 'outer PTC row must have exactly one badge');
  assert.match(outerBadges[0], /5\.0K→200/, 'badge carries the outer result before→after');
  assert.equal(innerBadges.length, 0, 'nested subcall row must not receive the outer badge');

  const hint = groupHeader.querySelector('.dsh-oswyn-group-hint');
  assert.ok(hint, 'group header shows aggregate hint for the compressed container row');
  assert.match(hint.textContent, /本组 2 次调用 · 压缩 1 次/);
  assert.match(hint.textContent, /5,000→200 字符/);
});

test('Client DOM: PTC run_code container row resolves its badge from the ledger when its output is collapsed (no marker in DOM)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc, {
    ok: true,
    config: { hideReplySummaryInUi: true },
    sessions: [{ sessionId: 's1', title: 't', history: [
      { seq: 77, mode: 'replace', toolName: 'run_code', callId: 'call_run_code_77', before: 9000, after: 300, summary: '- done', trigger: 'auto' }
    ] }]
  });
  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const groupHeader = new El('button'); group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);

  const wrap = new El('div'); wrap.setAttribute('data-chat-call-id', 'call_run_code_77');
  const row = new El('div'); row.setAttribute('data-tool', 'run_code'); row.setAttribute('data-state', 'done');
  const hdr = new El('div'); hdr.setAttribute('data-disclosure-row', 'true');
  const title = new El('span'); title._text = '代码 · Do work'; hdr.appendChild(title); row.appendChild(hdr);
  // Nested subcall row exists, but the outer tool result text is NOT mounted
  // (collapsed row has no output). The only source is the ledger callId.
  const innerWrap = new El('div'); innerWrap.setAttribute('data-chat-call-id', 'call_run_code_77:ptc:1');
  const inner = new El('div'); inner.setAttribute('data-tool', 'read'); inner.setAttribute('data-state', 'done');
  const ih = new El('div'); ih.setAttribute('data-disclosure-row', 'true'); inner.appendChild(ih); innerWrap.appendChild(inner); row.appendChild(innerWrap);
  wrap.appendChild(row); pbody.appendChild(wrap); doc.body.appendChild(group);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  const badges = findAll(hdr, BADGE);
  assert.equal(badges.length, 1, 'collapsed outer row must resolve its badge from the ledger callId');
  assert.match(badges[0].textContent, /9\.0K→300/, 'badge carries the ledger before→after');
  assert.equal(badges[0].getAttribute('data-tone'), 'auto', 'ledger auto trigger gets auto tone');
});

test('Client DOM: auto discard badge says 丢弃 with auto tone and discard mode', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc, {
    ok: true,
    config: { hideReplySummaryInUi: true },
    sessions: [{ sessionId: 's1', title: 't', history: [
      { seq: 5, mode: 'discard', toolName: 'bash', callId: 'call_discard', before: 3906, after: 129, trigger: 'auto', fact: 'Execution failed' }
    ] }]
  });
  const row = new El('div'); row.setAttribute('data-tool', 'bash'); row.setAttribute('data-state', 'done'); row.setAttribute('data-chat-call-id', 'call_discard');
  const hdr = new El('div'); hdr.setAttribute('data-disclosure-row', 'true');
  const title = new El('span'); title._text = 'bash failed'; hdr.appendChild(title); row.appendChild(hdr);
  doc.body.appendChild(row);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  const badge = row.querySelector('.dsh-oswyn-inline-badge');
  assert.ok(badge, 'discard row must have a badge');
  assert.match(badge.textContent, /^丢弃/);
  assert.equal(badge.getAttribute('data-mode'), 'discard');
  assert.equal(badge.getAttribute('data-tone'), 'auto');
});

test('Client DOM: group aggregate counts ALL calls and uses live before/after for uncompressed rows', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc, {
    ok: true,
    config: { hideReplySummaryInUi: true },
    sessions: [{
      sessionId: 's1', title: 't', history: [],
      liveTools: [
        { callId: 'call_a', before: 3906, after: 129, chars: 129, turn: 1 },
        { callId: 'call_b', before: 100, after: 100, chars: 100, turn: 1 },
        { callId: 'call_c', before: 200, after: 200, chars: 200, turn: 1 }
      ]
    }]
  });
  const group = new El('div'); group.setAttribute('data-step-process', 'true'); group.setAttribute('data-chat-turn', '1');
  const groupHeader = new El('button'); group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);
  function mk(callId, marker, label) {
    const row = new El('div'); row.setAttribute('data-tool', 'bash'); row.setAttribute('data-state', 'done'); row.setAttribute('data-chat-call-id', callId);
    const hdr = new El('div'); hdr.setAttribute('data-disclosure-row', 'true');
    const t = new El('span'); t._text = label; hdr.appendChild(t); row.appendChild(hdr);
    if (marker) { const o = new El('span'); o._text = marker; row.appendChild(o); }
    return row;
  }
  pbody.appendChild(mk('call_a', '[oswyn-meta: before=3906 after=129 keep=0 mode=discard seq=5]', 'bash failed'));
  pbody.appendChild(mk('call_b', '', 'bash ok 1'));
  pbody.appendChild(mk('call_c', '', 'bash ok 2'));
  doc.body.appendChild(group);
  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 700));
  const hint = groupHeader.querySelector('.dsh-oswyn-group-hint');
  assert.ok(hint, 'group hint exists');
  assert.match(hint.textContent, /本组 3 次调用 · 压缩 1 次/);
  assert.match(hint.textContent, /4,206→429 字符/);
  assert.match(hint.textContent, /省 3,777 字符/);
});

test('Client DOM: expanded row with inline [oswyn-meta:] preserves auto tone and displays discarded call inputChars from ledger', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc, {
    ok: true,
    config: { hideReplySummaryInUi: true },
    sessions: [{
      sessionId: 's1',
      title: 't',
      history: [
        { seq: 171, mode: 'discard', toolName: 'run_code', callId: 'call_disc_input', before: 708, inputChars: 612, after: 177, trigger: 'auto', fact: 'Execution failed' }
      ]
    }]
  });
  const row = new El('div'); row.setAttribute('data-tool', 'run_code'); row.setAttribute('data-state', 'done'); row.setAttribute('data-chat-call-id', 'call_disc_input');
  const hdr = new El('div'); hdr.setAttribute('data-disclosure-row', 'true');
  const title = new El('span'); title._text = '代码 · Inspect session'; hdr.appendChild(title); row.appendChild(hdr);
  const out = new El('span'); out._text = '[oswyn-meta: before=708 after=177 keep=0 mode=discard seq=171]\n[oswyn 整段已丢弃]\nExecution failed'; row.appendChild(out);
  doc.body.appendChild(row);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const badge = row.querySelector('.dsh-oswyn-inline-badge');
  assert.ok(badge, 'badge exists on expanded discard row');
  assert.equal(badge.getAttribute('data-tone'), 'auto', 'expanded row must preserve auto tone from ledger');
  assert.equal(badge.getAttribute('data-mode'), 'discard');
  assert.match(badge.textContent, /丢弃\s*708→177 -75%/);
  const panel = badge.querySelector('.dsh-oswyn-inline-panel');
  assert.ok(panel, 'detail panel exists');
  assert.match(panel.textContent, /含调用输入 612 字符/, 'detail panel shows discarded call input chars');
  assert.ok(panel.querySelector('[data-dsh-oswyn-chart]'), 'detail panel includes visual before→after chart');
});

test('Client DOM: reply-summary fold chip displays before→after character stats and reduction percentage, and expanding subcalls never flickers group stats', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc, {
    ok: true,
    config: { hideReplySummaryInUi: true },
    sessions: [{
      sessionId: 's_chip',
      title: 't',
      history: [
        { seq: 20, mode: 'reply', toolName: 'assistant_reply', before: 2500, after: 250, summary: '- 核心改动：优化浮窗与折叠条统计', trigger: 'agent' },
        { seq: 10, mode: 'truncate', toolName: 'run_code', callId: 'call_outer_stable', before: 8000, after: 1200, keepLines: 30, trigger: 'agent', summary: '- kept 30 lines' }
      ],
      liveTools: [
        { seq: 10, callId: 'call_outer_stable', toolName: 'run_code', chars: 8000, before: 8000, after: 8000, compressed: false },
        { seq: 12, callId: 'call_outer_stable', toolName: 'run_code', chars: 1200, before: 8000, after: 1200, compressed: true }
      ]
    }]
  });

  // 1) Reply summary block
  const msgBody = new El('div'); msgBody._cls.add('body');
  const p = new El('p'); p._text = 'Detailed explanation '.repeat(80); msgBody.appendChild(p);
  const wrap = new El('div'); wrap._cls.add('code-block');
  const pre = new El('pre');
  const code = new El('code'); code.setAttribute('data-lang', 'dsh-reply-summary');
  code._text = '- 核心改动：优化浮窗与折叠条统计';
  pre.appendChild(code); wrap.appendChild(pre); msgBody.appendChild(wrap);
  doc.body.appendChild(msgBody);

  // 2) Process group with outer run_code row (collapsed) and nested subcall row
  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const groupHeader = new El('button'); group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);

  const outerWrap = new El('div'); outerWrap.setAttribute('data-chat-call-id', 'call_outer_stable');
  const outer = new El('div'); outer.setAttribute('data-tool', 'run_code'); outer.setAttribute('data-state', 'done');
  const outerHdr = new El('div'); outerHdr.setAttribute('data-disclosure-row', 'true');
  const outerTitle = new El('span'); outerTitle._text = '代码 · Run tests'; outerHdr.appendChild(outerTitle); outer.appendChild(outerHdr);

  const innerWrap = new El('div'); innerWrap.setAttribute('data-chat-call-id', 'call_outer_stable:ptc:1');
  const inner = new El('div'); inner.setAttribute('data-tool', 'bash'); inner.setAttribute('data-state', 'done');
  const innerHdr = new El('div'); innerHdr.setAttribute('data-disclosure-row', 'true');
  const innerTitle = new El('span'); innerTitle._text = 'bash subcall'; innerHdr.appendChild(innerTitle); inner.appendChild(innerHdr);
  innerWrap.appendChild(inner); outer.appendChild(innerWrap);
  outerWrap.appendChild(outer); pbody.appendChild(outerWrap); doc.body.appendChild(group);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  // Verify reply chip shows stats: 2,500→250 字符 (-90%)
  const chip = doc.querySelector('.dsh-oswyn-fold-chip');
  assert.ok(chip, 'reply fold chip exists');
  assert.match(chip.textContent, /2,500→250 字符 \(-90%\)/, 'fold chip displays before→after chars and ratio');

  // Verify outer row badge is visible even when collapsed
  const outerBadge = outerHdr.querySelector('.dsh-oswyn-inline-badge');
  assert.ok(outerBadge, 'collapsed agent-compressed row shows badge immediately');
  assert.equal(outerBadge.getAttribute('data-tone'), 'agent', 'agent tone preserved');
  assert.match(outerBadge.textContent, /8\.0K→1\.2K -85%/);

  // Verify group header before expanding subcall
  const hintBefore = groupHeader.querySelector('.dsh-oswyn-group-hint').textContent;
  assert.match(hintBefore, /8,000→1,200 字符 -85%/);

  // Simulate user clicking to expand the nested subcall (which mounts 3000 chars of subcall output into inner)
  const subOutput = new El('div');
  subOutput._text = 'S'.repeat(3000);
  inner.appendChild(subOutput);
  await new Promise((r) => setTimeout(r, 500));

  const hintAfter = groupHeader.querySelector('.dsh-oswyn-group-hint').textContent;
  assert.equal(hintAfter, hintBefore, 'expanding nested subcall must NEVER change or flicker group header stats');
});

test('Client DOM: turn-tail pill borrows the footer typography (no own size/padding/underline, no 压缩 prefix)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8');
  const rule = (src.match(/'\.dsh-oswyn-turn-pill \{[^']*\}'/) || [])[0] || '';
  assert.ok(rule, 'turn pill base rule exists');
  assert.match(rule, /font:\s*inherit/, 'pill inherits the footer font shorthand');
  assert.match(rule, /font-size:\s*inherit/, 'pill must not set its own size');
  assert.match(rule, /color:\s*inherit/, 'pill must not set its own colour');
  assert.match(rule, /padding:\s*0/, 'pill must not pad itself like a chip');
  assert.match(rule, /border-radius:\s*0/, 'pill must not draw a rounded chip');
  assert.ok(!/font-size:\s*12px/.test(rule), 'pill must not pin a 12px size (it looked larger than the footer)');

  const hover = (src.match(/'\.dsh-oswyn-turn-pill:hover[^']*\}'/) || [])[0] || '';
  assert.ok(hover, 'hover rule exists');
  assert.ok(!/text-decoration:\s*underline/.test(hover), 'hover must not underline');
  assert.match(hover, /text-decoration:\s*none/, 'hover keeps the footer look');

  // The visible label is a bare value; "压缩" may only survive inside a tooltip.
  // Match the pill's own assignment, not the popover heading (压缩统计) or the reply
  // fold chip (已压缩), both of which legitimately contain the word.
  const pillLabel = src.match(/chip\.textContent = \(m\.before > 0 && pct > 0\)[\s\S]{0,80}?;/);
  assert.ok(pillLabel, 'pill label assignment found');
  assert.ok(!/压缩/.test(pillLabel[0]), 'pill label must not carry a 压缩 prefix');
  assert.match(pillLabel[0], /−' \+ pct/, 'pill shows a bare percentage');
  assert.match(src, /title: '本轮压缩/, 'tooltip still explains what the number means');
});

test('Client DOM: reply marker never blinks — ledger refresh cannot un-fold an already folded reply memo', async () => {
  const doc = makeDoc();
  let ledger = { ok: true, config: { hideReplySummaryInUi: true, foldReplySummary: true }, sessions: [] };
  const mod = loadClient(doc, ledger);
  // Fake host exposes the current conversation marker, so the plugin can tell
  // "ledger not loaded yet" apart from "this conversation has no reply summaries".
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's1'); doc.body.appendChild(marker);

  const msg = new El('div');
  const prose = new El('p'); prose._text = 'Done. Summary below.'; msg.appendChild(prose);
  const wrap = new El('div'); wrap._cls.add('code-block');
  const pre = new El('pre');
  const code = new El('code'); code.setAttribute('data-lang', 'dsh-reply-summary'); code._text = '- 改动：折叠粘性'; pre.appendChild(code);
  wrap.appendChild(pre); msg.appendChild(wrap);
  doc.body.appendChild(msg);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));

  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'reply memo is folded into exactly one chip');
  assert.equal(wrap.style.display, 'none', 'raw fence stays collapsed');

  // Ledger poll returns an EMPTY / partial ledger (older conversation scrolled out).
  // It must not un-fold the block nor drop the chip.
  ledger.sessions = [];
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'chip survives a ledger refresh');
  assert.equal(wrap.style.display, 'none', 'folded block is not re-revealed by a ledger refresh');
  assert.equal(wrap.getAttribute('data-oswyn-fence-kind'), 'reply', 'fence classification is sticky');

  // A ledger that finally reports a TOOL summary with the same body must not flip it either.
  ledger.sessions = [{ sessionId: 's1', history: [{ mode: 'truncate', summary: '- 改动：折叠粘性', before: 100, after: 20 }] }];
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(wrap.getAttribute('data-oswyn-fence-kind'), 'reply', 'tool ledger entry cannot reclassify a reply memo');
  assert.equal(wrap.style.display, 'none', 'still folded after a contradictory ledger entry');
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'still exactly one chip');
});

test('Client DOM: ledger-backed reply chip is not created or destroyed before the ledger covers this conversation', async () => {
  const doc = makeDoc();
  const ledger = { ok: true, config: { hideReplySummaryInUi: true, foldReplySummary: true }, sessions: [] };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's2'); doc.body.appendChild(marker);

  const turn = new El('div'); turn.setAttribute('data-chat-turn', '1');
  const body = new El('div'); body._text = 'answer body'; turn.appendChild(body);
  const actions = new El('div'); actions._cls.add('Xhh_actions');
  const branch = new El('button'); branch._cls.add('Xhh_branch'); actions.appendChild(branch);
  turn.appendChild(actions); doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(doc.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 0, 'no chip before the ledger knows this conversation');

  // The conversation now appears in the ledger with one reply summary.
  ledger.sessions = [{ sessionId: 's2', history: [{ mode: 'reply', summary: '- memo', before: 800, after: 120 }] }];
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(doc.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 0, 'ledger reply chip is not invented out of thin air');

  // Another poll without the conversation must not remove an existing chip either.
  ledger.sessions = [];
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(doc.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 0, 'stable across polls');
});

test('Client DOM: ONE turn renders exactly ONE reply marker even though DSH stamps data-chat-turn on every flow node AND the step-process group', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, foldReplySummary: true },
    globalStats: { totalTokensSaved: 0, totalTruncations: 0, totalReplacements: 0, totalDiscards: 0, totalPruneCalls: 0, totalReplySummaries: 1 },
    sessions: [{
      sessionId: 's_dup',
      history: [{ turn: 1, mode: 'reply', before: 2000, after: 400, summary: '- memo one' }]
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_dup'); doc.body.appendChild(marker);

  // One turn = the assistant flow node PLUS a nested step-process group, both
  // carrying data-chat-turn (this mirrors DSH's real markup).
  const turn = new El('div'); turn.setAttribute('data-chat-turn', '1');
  const group = new El('div'); group.setAttribute('data-chat-turn', '1'); group.setAttribute('data-step-process', 'true');
  const body = new El('div'); body._text = 'answer body'; group.appendChild(body);
  const gActions = new El('div'); gActions._cls.add('Xhh_actions');
  const gBranch = new El('button'); gBranch._cls.add('Xhh_branch'); gBranch.setAttribute('data-action', 'branch'); gActions.appendChild(gBranch);
  group.appendChild(gActions); turn.appendChild(group);
  const tActions = new El('div'); tActions._cls.add('Xhh_actions');
  const tBranch = new El('button'); tBranch._cls.add('Xhh_branch'); tBranch.setAttribute('data-action', 'branch'); tActions.appendChild(tBranch);
  turn.appendChild(tActions);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(doc.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 1, 'exactly one ledger reply chip for the turn');

  await new Promise((r) => setTimeout(r, 500));
  assert.equal(doc.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 1, 'still exactly one chip after another sync');
});

test('Client DOM: a folded reply fence suppresses the ledger chip for the SAME turn even when they sit in different subtrees', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, foldReplySummary: true },
    globalStats: { totalTokensSaved: 0, totalTruncations: 0, totalReplacements: 0, totalDiscards: 0, totalPruneCalls: 0, totalReplySummaries: 1 },
    sessions: [{
      sessionId: 's_mix',
      history: [{ turn: 2, mode: 'reply', before: 1800, after: 300, summary: '- memo two' }]
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_mix'); doc.body.appendChild(marker);

  const turn = new El('div'); turn.setAttribute('data-chat-turn', '2');
  const body = new El('div');
  const wrap = new El('div'); wrap._cls.add('code-block');
  const pre = new El('pre');
  const code = new El('code'); code.setAttribute('data-lang', 'dsh-reply-summary'); code._text = '- memo two';
  pre.appendChild(code); wrap.appendChild(pre); body.appendChild(wrap);
  turn.appendChild(body);
  const actions = new El('div'); actions._cls.add('Xhh_actions');
  const branch = new El('button'); branch._cls.add('Xhh_branch'); branch.setAttribute('data-action', 'branch'); actions.appendChild(branch);
  turn.appendChild(actions);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 700));

  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'only the DOM fold chip exists');
  assert.equal(doc.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 0, 'no second, ledger-backed marker for the same turn');
  assert.equal(wrap.style.display, 'none', 'fence stays folded');
});

test('Client DOM: reply memo with free-form bullets (no known key words) still folds into a chip', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const msg = new El('div'); msg.setAttribute('data-chat-flow-kind', 'message');
  const wrap = new El('div'); wrap._cls.add('code-block');
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = '代码块'; banner.appendChild(info); wrap.appendChild(banner);
  const pre = new El('pre');
  const code = new El('code');
  code._text = '- 移植核心洞察：本地 CLI 的硬编码路径\n- 用户所说的 "Potato Mode" 实为风格指令\n- 已装：dsh-oswyn 插件';
  pre.appendChild(code); wrap.appendChild(pre); msg.appendChild(wrap);
  doc.body.appendChild(msg);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'free-form bullet memo folds');
  assert.equal(wrap.style.display, 'none', 'raw fence hidden');
});

test('Client DOM: reply memo inside a step-process group still folds (group no longer blocks reply detection)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const wrap = new El('div'); wrap._cls.add('code-block');
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = '代码块'; banner.appendChild(info); wrap.appendChild(banner);
  const pre = new El('pre');
  const code = new El('code'); code._text = '- 结论：分组容器内的回复备忘\n- 关键细节：仍然要折叠';
  pre.appendChild(code); wrap.appendChild(pre); group.appendChild(wrap);
  doc.body.appendChild(group);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'chip created inside step-process group');
  assert.equal(wrap.style.display, 'none', 'fence folded');
});

test('Client DOM: tool fences stay hidden across repeated sync passes (sticky tool verdict must not unmark)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const wrap = new El('div'); wrap._cls.add('code-block');
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = '代码块'; banner.appendChild(info); wrap.appendChild(banner);
  const pre = new El('pre');
  const code = new El('code'); code._text = 'truncate keep 8 lines\n- kept prefix';
  pre.appendChild(code); wrap.appendChild(pre);
  doc.body.appendChild(wrap);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(wrap.style.display, 'none', 'tool fence hidden on first pass');
  assert.equal(wrap.getAttribute('data-oswyn-fence-kind'), 'tool', 'classified as tool');

  await new Promise((r) => setTimeout(r, 900));
  assert.equal(wrap.style.display, 'none', 'tool fence stays hidden after more sync passes');
  assert.equal(wrap.getAttribute('data-oswyn-fence-kind'), 'tool', 'verdict stays tool');
});

test('Client DOM: reply chip keeps its before→after figure when no ledger entry exists (measured from the message body)', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc); // empty ledger on purpose
  const msg = new El('div');
  const prose = new El('p'); prose._text = '这是一段很长的回复正文，用来验证压缩前的字符数可以从消息容器里量出来。'.repeat(4);
  msg.appendChild(prose);
  const wrap = new El('div'); wrap._cls.add('code-block');
  const pre = new El('pre');
  const code = new El('code'); code.setAttribute('data-lang', 'dsh-reply-summary');
  code._text = '- 改动：把浮窗恢复\n- 验证：标记显示正常';
  pre.appendChild(code); wrap.appendChild(pre); msg.appendChild(wrap);
  doc.body.appendChild(msg);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  const chip = doc.querySelector('.dsh-oswyn-fold-chip');
  assert.ok(chip, 'chip exists');
  assert.match(chip.textContent, /已压缩\s+[\d,]+→[\d,]+\s*字符/, 'chip shows before→after characters');
  assert.match(chip.textContent, /-\d+%/, 'chip shows the reduction percentage');
});

test('Client DOM: fence body extraction ignores CodeToolbar chrome when no content wrapper exists', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const wrap = new El('div'); wrap._cls.add('md-code-block');
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = '代码块'; banner.appendChild(info);
  const copy = new El('button'); copy._text = '复制'; banner.appendChild(copy);
  wrap.appendChild(banner);
  const pre = new El('pre');
  const code = new El('code'); code._text = '- 改动：没有 content 包装时也不能把工具栏当正文\n- 验证：仍要折叠';
  pre.appendChild(code); wrap.appendChild(pre);
  doc.body.appendChild(wrap);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'chip still created');
  assert.equal(wrap.style.display, 'none', 'block folded');
});

test('Client DOM: a chip created before the toolbar renders survives the toolbar appearing later', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const wrap = new El('div'); wrap._cls.add('md-code-block');
  const pre = new El('pre');
  const code = new El('code'); code._text = '- 结论：先折叠后渲染工具栏\n- 关键细节：标记不能消失';
  pre.appendChild(code); wrap.appendChild(pre);
  doc.body.appendChild(wrap);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'chip created on first pass');

  // Toolbar arrives on a later React render.
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = '代码块'; banner.appendChild(info);
  const copy = new El('button'); copy._text = '复制'; banner.appendChild(copy);
  wrap.insertBefore(banner, pre);

  await new Promise((r) => setTimeout(r, 900));
  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'chip survives the toolbar render');
  assert.equal(wrap.style.display, 'none', 'block remains folded');
  assert.equal(wrap.getAttribute('data-oswyn-fence-kind'), 'reply', 'classification unchanged');
});

test('Client DOM: leading fence wrapped in a seat element BEFORE answer prose NEVER shows a 已压缩 chip before the answer', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const turn = new El('div'); turn.setAttribute('data-chat-turn', '1');
  const mdRoot = new El('div'); mdRoot._cls.add('markdown-body');

  // Leading fence wrapped in its own DSH seat element (nextElementSibling of wrap is null!)
  const leadSeat = new El('div'); leadSeat._cls.add('seat');
  const leadWrap = new El('div'); leadWrap._cls.add('md-code-block');
  const leadBanner = new El('div'); leadBanner.setAttribute('data-code-block-banner', 'true');
  const leadInfo = new El('div'); leadInfo._cls.add('infostring'); leadInfo._text = '代码块'; leadBanner.appendChild(leadInfo);
  leadWrap.appendChild(leadBanner);
  const leadPre = new El('pre');
  const leadCode = new El('code'); leadCode._text = '- 工具摘要：已读取 state.js\n- 关键发现：定位到重复标记';
  leadPre.appendChild(leadCode); leadWrap.appendChild(leadPre);
  leadSeat.appendChild(leadWrap);
  mdRoot.appendChild(leadSeat);

  // Answer prose AFTER the leading fence
  const proseSeat = new El('div'); proseSeat._cls.add('seat');
  const prose = new El('p'); prose._text = '问题已经定位：isTrailingFence 只检查了同级兄弟节点，没有穿透包装层。';
  proseSeat.appendChild(prose);
  mdRoot.appendChild(proseSeat);

  // Trailing reply-summary fence at the END of the answer
  const tailSeat = new El('div'); tailSeat._cls.add('seat');
  const tailWrap = new El('div'); tailWrap._cls.add('md-code-block');
  const tailBanner = new El('div'); tailBanner.setAttribute('data-code-block-banner', 'true');
  const tailInfo = new El('div'); tailInfo._cls.add('infostring'); tailInfo._text = '代码块'; tailBanner.appendChild(tailInfo);
  tailWrap.appendChild(tailBanner);
  const tailPre = new El('pre');
  const tailCode = new El('code'); tailCode._text = '- 结论：修复了回答前面出现重复标记的问题\n- 改动：lib/client/fence-fold.js';
  tailPre.appendChild(tailCode); tailWrap.appendChild(tailPre);
  tailSeat.appendChild(tailWrap);
  mdRoot.appendChild(tailSeat);

  turn.appendChild(mdRoot);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const chips = doc.querySelectorAll('.dsh-oswyn-fold-chip');
  assert.equal(chips.length, 1, 'only ONE reply chip should exist in the turn (at the end of the answer)');
  assert.equal(leadSeat.querySelectorAll('.dsh-oswyn-fold-chip').length, 0, 'NO chip before the answer prose');
  assert.equal(leadWrap.style.display, 'none', 'leading bullet memo before answer prose must be hidden silently');
  assert.equal(tailSeat.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'chip sits at the trailing reply-summary');
});

test('Client DOM: reply-summary fence with stray </reply-summary> closing tag still folds into a chip', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const turn = new El('div'); turn.setAttribute('data-chat-turn', '1');
  const prose = new El('p'); prose._text = 'issue #1 已回帖，说明了根因和升级方式。';
  turn.appendChild(prose);
  const wrap = new El('div'); wrap._cls.add('md-code-block');
  const banner = new El('div'); banner.setAttribute('data-code-block-banner', 'true');
  const info = new El('div'); info._cls.add('infostring'); info._text = '代码块'; banner.appendChild(info);
  wrap.appendChild(banner);
  const pre = new El('pre');
  const code = new El('code');
  code._text = '- 崩溃：DSH Inspector 枚举导致重启。\n- v1.0.9：commit 00a7739 / npm latest 1.0.9。\n</reply-summary>';
  pre.appendChild(code); wrap.appendChild(pre);
  turn.appendChild(wrap);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  assert.equal(doc.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'mixed fence + </reply-summary> folds into chip');
  assert.equal(wrap.style.display, 'none', 'raw fence hidden');
});

test('Client DOM: streaming prose arriving after an early fence removes any premature chip before the answer', async () => {
  const doc = makeDoc();
  const mod = loadClient(doc);
  const turn = new El('div'); turn.setAttribute('data-chat-turn', '3');
  const mdRoot = new El('div'); mdRoot._cls.add('markdown-body');

  // Step 1: only the leading fence has streamed so far
  const leadSeat = new El('div'); leadSeat._cls.add('seat');
  const leadWrap = new El('div'); leadWrap._cls.add('md-code-block');
  const leadPre = new El('pre');
  const leadCode = new El('code'); leadCode._text = '- 读取结果：state.js 已检查\n- 结论：准备修复';
  leadPre.appendChild(leadCode); leadWrap.appendChild(leadPre);
  leadSeat.appendChild(leadWrap);
  mdRoot.appendChild(leadSeat);
  turn.appendChild(mdRoot);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(leadSeat.querySelectorAll('.dsh-oswyn-fold-chip').length, 0, 'early fence with no preceding answer prose must be hidden silently, never flashing a bare 已压缩 chip');
  assert.equal(leadWrap.style.display, 'none', 'early fence stays hidden during streaming');

  // Step 2: answer prose and trailing reply-summary stream in AFTER the leading fence
  const proseSeat = new El('div'); proseSeat._cls.add('seat');
  const prose = new El('p'); prose._text = '这是流式输出后到达的正文回答内容，长度足够长以代表真正的回答。';
  proseSeat.appendChild(prose);
  mdRoot.appendChild(proseSeat);

  const tailSeat = new El('div'); tailSeat._cls.add('seat');
  const tailWrap = new El('div'); tailWrap._cls.add('md-code-block');
  const tailPre = new El('pre');
  const tailCode = new El('code'); tailCode.setAttribute('data-lang', 'dsh-reply-summary');
  tailCode._text = '- 最终备忘：修复完成';
  tailPre.appendChild(tailCode); tailWrap.appendChild(tailPre);
  tailSeat.appendChild(tailWrap);
  mdRoot.appendChild(tailSeat);

  // Wait for the follow-up sync pass (at 400ms) after the DOM mutation
  await new Promise((r) => setTimeout(r, 400));
  const leadChips = leadSeat.querySelectorAll('.dsh-oswyn-fold-chip');
  assert.equal(leadChips.length, 0, 'premature chip before the answer must be removed once answer prose arrives');
  assert.equal(tailSeat.querySelectorAll('.dsh-oswyn-fold-chip').length, 1, 'trailing reply-summary keeps its single chip');
});

test('Client DOM: fallback reply chip attaches to the final answer action bar, never inside a preceding step-process group', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, foldReplySummary: true },
    globalStats: { totalTokensSaved: 0, totalTruncations: 0, totalReplacements: 0, totalDiscards: 0, totalPruneCalls: 0, totalReplySummaries: 1 },
    sessions: [{
      sessionId: 's_tail',
      history: [{ turn: 1, mode: 'reply', before: 2000, after: 400, summary: '- memo tail' }]
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_tail'); doc.body.appendChild(marker);

  const turn = new El('div'); turn.setAttribute('data-chat-turn', '1');
  const group = new El('div'); group.setAttribute('data-chat-turn', '1'); group.setAttribute('data-step-process', 'true');
  const gActions = new El('div'); gActions._cls.add('Xhh_actions');
  const gBranch = new El('button'); gBranch.setAttribute('data-action', 'branch'); gActions.appendChild(gBranch);
  group.appendChild(gActions);
  turn.appendChild(group);

  const answer = new El('p'); answer._text = 'Final answer text'; turn.appendChild(answer);
  const tActions = new El('div'); tActions._cls.add('Xhh_actions');
  const tBranch = new El('button'); tBranch.setAttribute('data-action', 'branch'); tActions.appendChild(tBranch);
  turn.appendChild(tActions);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  assert.equal(group.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 0, 'fallback chip must NOT appear inside step-process before the answer');
  assert.equal(turn.querySelectorAll('[data-oswyn-reply-fallback-wrap]').length, 1, 'fallback chip appears once at the turn footer after the answer');
  const wrapIdx = turn.children.findIndex((c) => c.hasAttribute('data-oswyn-reply-fallback-wrap'));
  const answerIdx = turn.children.indexOf(answer);
  assert.ok(wrapIdx > answerIdx, 'fallback chip must appear AFTER the answer, not before it');
});

test('Client DOM: v2.4 turn-level deep distillation renders a per-turn 已轮次蒸馏 chip and turn-tail marker', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, foldReplySummary: true, perTurnStats: true },
    globalStats: { totalTokensSaved: 0, totalTruncations: 0, totalReplacements: 0, totalDiscards: 0, totalPruneCalls: 0, totalReplySummaries: 0 },
    sessions: [{
      sessionId: 's_deep_ui',
      history: [],
      distill: {
        events: 1,
        rawTokens: 20000,
        distTokens: 2000,
        surplusTokens: 18000,
        turns: {
          '1': { reason: 'volume', rawTokens: 20000, distTokens: 2000, surplusTokens: 18000, at: Date.now() }
        }
      }
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_deep_ui'); doc.body.appendChild(marker);

  const turn = new El('div'); turn.setAttribute('data-chat-turn', '1');
  const answer = new El('p'); answer._text = 'Turn 1 final answer'; turn.appendChild(answer);
  const actions = new El('div'); actions._cls.add('Xhh_actions');
  const branch = new El('button'); branch.setAttribute('data-action', 'branch'); actions.appendChild(branch);
  turn.appendChild(actions);
  doc.body.appendChild(turn);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const deepChip = doc.querySelector('[data-oswyn-deep-turn-chip="1"]');
  assert.ok(deepChip, 'per-turn 2.4 deep-distill chip must render');
  assert.match(deepChip.textContent, /已轮次蒸馏/, 'chip label indicates turn distillation');
  assert.match(deepChip.textContent, /-90%/, 'chip shows token reduction percentage');

  const turnPill = turn.querySelector('[data-oswyn-turn-tail]');
  assert.ok(turnPill, 'turn-tail pill renders for deep-distilled turn even with 0 row-level compressions');
  assert.equal(turnPill.getAttribute('data-oswyn-deep-turn'), 'true');
  assert.ok(!/轮次蒸馏/.test(turnPill.textContent), 'branch-side turn pill omits 轮次蒸馏 wording');
  assert.match(turnPill.textContent, /−90%/);
});

test('Client DOM: new-version frontend compatibility — data-disclosure-header + dynamic stat-dialog hash + semantic fallback classes', async () => {
  const doc = makeDoc();
  // Simulate new DSH frontend stat-dialog.module.css with updated CSS-module hash (-Fl-UW_*).
  const hostStyle = new El('style');
  hostStyle.setAttribute('data-plugin-css', '@deepseek-ai/dsh-client-ui-chat/stat-dialog.module.css');
  hostStyle._text = '.-Fl-UW_panel{position:fixed}.-Fl-UW_title{display:flex}.-Fl-UW_titleLabel{display:inline-flex}.-Fl-UW_titleRule{border-top:0.5px solid}.-Fl-UW_titleValue{font-variant-numeric:tabular-nums}.-Fl-UW_details{display:grid}';
  doc.body.appendChild(hostStyle);

  const mod = loadClient(doc);
  const row = new El('div');
  row.setAttribute('data-tool', 'bash');
  row.setAttribute('data-state', 'done');
  const hdr = new El('div');
  hdr.setAttribute('data-disclosure-header', 'true');
  const title = new El('span'); title._text = 'bash command';
  hdr.appendChild(title);
  row.appendChild(hdr);
  const out = new El('span');
  out._text = '[oswyn-meta: before=4000 after=400 keep=0 mode=replace seq=9]';
  row.appendChild(out);
  doc.body.appendChild(row);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 500));

  const badge = hdr.querySelector('.dsh-oswyn-inline-badge');
  assert.ok(badge, 'badge attaches inside new-version [data-disclosure-header]');
  assert.match(badge.textContent, /4\.0K→400 -90%/);

  const panel = badge.querySelector('.dsh-oswyn-inline-panel');
  assert.ok(panel, 'detail panel exists');
  assert.ok(panel.classList.contains('-Fl-UW_panel'), 'dynamically picks up live host stat-dialog panel hash');
  assert.ok(panel.classList.contains('dsh-oswyn-stat-panel'), 'always includes semantic fallback class');
  assert.ok(!panel.classList.contains('mR10tW_panel'), 'must not hardcode dead mR10tW hash');
});

test('Client DOM: new-version frontend compatibility — composer stat chip attaches in Compact PlainPill mode (span without button)', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, contextRatioBadge: true },
    globalStats: { totalTokensSaved: 1200, totalTruncations: 1, totalReplacements: 0, totalDiscards: 0, totalPruneCalls: 0, totalReplySummaries: 0, avgSavingsRate: 75 },
    sessions: [{
      sessionId: 's_compact',
      avgSavingsRate: 75,
      totalTokensSaved: 1200,
      history: [{ turn: 1, mode: 'truncate', before: 4000, after: 1000, trigger: 'agent' }]
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_compact'); doc.body.appendChild(marker);

  // New-version Compact mode PlainPill: span[data-composer-stat] > span.pill > span.label (no <button>).
  const dock = new El('div'); dock.setAttribute('data-composer-dock', 'true');
  const hostStat = new El('span');
  hostStat.setAttribute('data-composer-stat', 'activity');
  hostStat.className = 'OpZ85W_anchor';
  const plainPill = new El('span');
  plainPill.className = 'OpZ85W_pill';
  const plainLabel = new El('span');
  plainLabel.className = 'OpZ85W_label';
  plainLabel._text = '42 tok/s';
  plainPill.appendChild(plainLabel);
  hostStat.appendChild(plainPill);
  dock.appendChild(hostStat);
  doc.body.appendChild(dock);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const oswynStat = dock.querySelector('span[data-composer-stat="oswyn"]');
  assert.ok(oswynStat, 'composer stat chip renders next to Compact PlainPill host stat');
  assert.match(oswynStat.textContent, /−75%/);
});

test('Client DOM: new-version frontend compatibility — data-turn-tail + data-clock=end anchors per-turn markers without branch button or usage text', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, foldReplySummary: true, perTurnStats: true },
    globalStats: { totalTokensSaved: 500, totalTruncations: 1, totalReplacements: 0, totalDiscards: 0, totalPruneCalls: 0, totalReplySummaries: 1 },
    sessions: [{
      sessionId: 's_tail_v2',
      history: [
        { turn: 2, mode: 'truncate', before: 2000, after: 400, trigger: 'agent' },
        { turn: 2, mode: 'reply', before: 1500, after: 300, summary: '- compact memo' }
      ]
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_tail_v2'); doc.body.appendChild(marker);

  // New-version TurnTailNodeView in Compact mode with fork disabled:
  // div[data-turn-tail="2"] > div[data-clock="end"] (copy button only, no branch, no usage).
  const turnTail = new El('div');
  turnTail.setAttribute('data-turn-tail', '2');
  const actions = new El('div');
  actions.setAttribute('data-clock', 'end');
  const copyBtn = new El('button');
  copyBtn.setAttribute('aria-label', '复制');
  actions.appendChild(copyBtn);
  turnTail.appendChild(actions);
  doc.body.appendChild(turnTail);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const pill = actions.querySelector('[data-oswyn-turn-tail]');
  assert.ok(pill, 'per-turn compression pill anchors inside new-version [data-turn-tail] [data-clock="end"]');
  assert.match(pill.textContent, /−80%/);
  const replyChip = turnTail.querySelector('[data-oswyn-reply-fallback-wrap]');
  assert.ok(replyChip, 'reply fallback chip attaches above [data-clock="end"] actions row');
});

test('Client DOM: new-version collapsible PTC wrapper card shows badge on outer header when COLLAPSED and stays there (left-aligned after title) when EXPANDED', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true },
    sessions: [{
      sessionId: 's_ptc_wrap',
      history: [
        { seq: 15, mode: 'replace', toolName: 'run_code', callId: 'call_ptc_wrap', before: 1000, after: 350, trigger: 'agent', summary: '- recall ok' }
      ],
      liveTools: [
        { callId: 'call_ptc_wrap', toolName: 'run_code', before: 1000, after: 350, compressed: true }
      ]
    }]
  };
  const mod = loadClient(doc, ledger);

  const group = new El('div'); group.setAttribute('data-step-process', 'true');
  const groupHeader = new El('button'); groupHeader.setAttribute('data-process-activity', 'code'); groupHeader._text = '已调用工具并运行了代码';
  group.appendChild(groupHeader);
  const pbody = new El('div'); pbody.setAttribute('data-step-process-body', 'true'); group.appendChild(pbody);

  // Collapsed PTC wrapper card: outer header is mounted, inner #源代码 div[data-tool] is NOT mounted yet.
  const ptcWrap = new El('div'); ptcWrap.setAttribute('data-chat-call-id', 'call_ptc_wrap');
  const outerHdr = new El('button'); outerHdr.setAttribute('aria-expanded', 'false');
  const outerTitle = new El('span'); outerTitle._text = '工具调用 ×2 · 验证完整输出可通过 recall 召回';
  outerHdr.appendChild(outerTitle);
  ptcWrap.appendChild(outerHdr);
  pbody.appendChild(ptcWrap);
  doc.body.appendChild(group);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  // 1) Collapsed state: badge MUST be visible on the outer header AND left-aligned after text (data-dsh-oswyn-has-badge=true).
  const collapsedBadges = findAll(outerHdr, BADGE);
  assert.equal(collapsedBadges.length, 1, 'badge visible on outer PTC header even when collapsed');
  assert.match(collapsedBadges[0].textContent, /1\.0K→350 -65%/);
  assert.equal(outerHdr.getAttribute('data-dsh-oswyn-has-badge'), 'true', 'header marked for non-right-aligned inline placement');

  // Group header hint MUST also be visible while the PTC card is collapsed.
  const collapsedHint = groupHeader.querySelector('.dsh-oswyn-group-hint');
  assert.ok(collapsedHint, 'group header hint visible even when PTC card is collapsed');
  assert.match(collapsedHint.textContent, /1,000→350 字符 -65%/);

  // 2) Expanded state: inner #源代码 div[data-tool="run_code"] mounts inside ptcWrap (sharing call_ptc_wrap).
  outerHdr.setAttribute('aria-expanded', 'true');
  const srcRow = new El('div'); srcRow.setAttribute('data-tool', 'run_code'); srcRow.setAttribute('data-state', 'done');
  const srcHdr = new El('div'); srcHdr.setAttribute('data-disclosure-row', 'true');
  const srcTitle = new El('span'); srcTitle._text = '# 源代码'; srcHdr.appendChild(srcTitle);
  srcRow.appendChild(srcHdr);
  ptcWrap.appendChild(srcRow);

  await new Promise((r) => setTimeout(r, 500));
  assert.equal(findAll(outerHdr, BADGE).length, 1, 'badge stays on outer PTC header when expanded');
  assert.equal(findAll(srcHdr, BADGE).length, 0, 'inner #源代码 row must NOT receive a duplicate badge');
});

test('Client DOM: bottom composer stat detail dialog shows only 额外输出时间 (Turbo timing rows hidden)', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, contextRatioBadge: true, contextRatioDetail: true },
    globalStats: {
      totalTokensSaved: 2000,
      totalTruncations: 2,
      totalReplacements: 1,
      totalDiscards: 0,
      totalPruneCalls: 0,
      totalReplySummaries: 0,
      avgSavingsRate: 78,
      timing: { extraOutputMs: 1850, extraOutputSteps: 4, turboSavedMs: 900, turboWaitMs: 250, netExtraMs: 950 }
    },
    sessions: [{
      sessionId: 's_timing_pop',
      avgSavingsRate: 78,
      totalTokensSaved: 2000,
      totalNetTokensSaved: 1700,
      history: [{ turn: 1, mode: 'truncate', before: 5000, after: 1100, trigger: 'agent' }],
      timing: {
        extraOutputMs: 1850,
        extraOutputSteps: 4,
        turboSavedMs: 900,
        turboWaitMs: 250,
        netExtraMs: 950,
        stepsCallFirst: 3,
        stepsSummaryFirst: 1,
        thinkingFallbacks: 1,
        summaryCompletedBeforeTool: 2,
        summaryCompletedAfterTool: 1
      }
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_timing_pop'); doc.body.appendChild(marker);

  const dock = new El('div'); dock.setAttribute('data-composer-dock', 'true');
  const hostStat = new El('span'); hostStat.setAttribute('data-composer-stat', 'usage');
  const hostBtn = new El('button'); hostBtn.setAttribute('aria-haspopup', 'dialog');
  const hostLbl = new El('span'); hostLbl._text = '12K';
  hostBtn.appendChild(hostLbl); hostStat.appendChild(hostBtn); dock.appendChild(hostStat);
  doc.body.appendChild(dock);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const oswynChip = dock.querySelector('span[data-composer-stat="oswyn"]');
  assert.ok(oswynChip, 'composer stat chip rendered');
  const oswynBtn = oswynChip.querySelector('button');
  assert.ok(oswynBtn, 'composer stat button rendered');
  // Stub getBoundingClientRect for popover positioning
  oswynChip.getBoundingClientRect = () => ({ left: 100, top: 500, bottom: 520, right: 160, width: 60, height: 20 });
  (oswynBtn._listeners.click || []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));

  const dialog = doc.querySelector('[data-oswyn-detail="1"]');
  assert.ok(dialog, 'composer detail dialog opens on click');
  const txt = dialog.textContent;
  assert.match(txt, /额外输出时间/, 'shows 额外输出时间');
  assert.match(txt, /1\.9s（4 步）/, 'formats extraOutputMs and step count');
  assert.ok(!/Turbo 节约时间/.test(txt), 'hides Turbo 节约时间');
  assert.ok(!/Turbo 等待时间/.test(txt), 'hides Turbo 等待时间');
  assert.ok(!/净额外耗时/.test(txt), 'hides 净额外耗时');
});

test('Client DOM: composer stat popover stays anchored above trigger, falls back from zero-rect anchor, and toggles closed', async () => {
  const doc = makeDoc();
  const ledger = {
    ok: true,
    config: { hideReplySummaryInUi: true, contextRatioBadge: true, contextRatioDetail: true },
    globalStats: { totalTokensSaved: 5000, totalTruncations: 4, avgSavingsRate: 80 },
    sessions: [{
      sessionId: 's_pos_fix',
      avgSavingsRate: 80,
      totalTokensSaved: 5000,
      totalNetTokensSaved: 4500,
      history: [{ turn: 1, mode: 'truncate', before: 8000, after: 1600, trigger: 'agent' }],
      timing: { extraOutputMs: 1200, extraOutputSteps: 2 }
    }]
  };
  const mod = loadClient(doc, ledger);
  const marker = new El('div'); marker.setAttribute('data-conversation-session', 's_pos_fix'); doc.body.appendChild(marker);

  const dock = new El('div'); dock.setAttribute('data-composer-dock', 'true');
  const hostStat = new El('span'); hostStat.setAttribute('data-composer-stat', 'usage');
  hostStat.getBoundingClientRect = () => ({ left: 220, top: 680, bottom: 700, right: 300, width: 80, height: 20 });
  const hostBtn = new El('button'); hostBtn.setAttribute('aria-haspopup', 'dialog');
  const hostLbl = new El('span'); hostLbl._text = '12K';
  hostBtn.appendChild(hostLbl); hostStat.appendChild(hostBtn); dock.appendChild(hostStat);
  doc.body.appendChild(dock);

  const ctx = { effect(fn) { return fn(); }, get() {}, on() {}, logger: { info() {}, warn() {}, debug() {} } };
  mod.apply(ctx);
  await new Promise((r) => setTimeout(r, 600));

  const oswynChip = dock.querySelector('span[data-composer-stat="oswyn"]');
  const oswynBtn = oswynChip.querySelector('button');
  // 1) Simulate stale/zero-rect click target while hostStat has real bottom geometry.
  oswynBtn.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 0, right: 0, width: 0, height: 0 });
  oswynChip.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 0, right: 0, width: 0, height: 0 });
  (oswynBtn._listeners.click || []).forEach((fn) => fn({ currentTarget: oswynBtn, preventDefault() {}, stopPropagation() {} }));

  const dialog = doc.querySelector('[data-oswyn-detail="1"]');
  assert.ok(dialog, 'popover opens');
  // Should resolve from hostStat (top=680, left=220) instead of jumping to top=8px, left=8px
  assert.equal(dialog.style.left, '220px', 'left follows resolved bottom anchor');
  assert.equal(dialog.style.top, '472px', 'top sits directly above resolved bottom anchor (680 - 8 - 200)');
  assert.equal(dialog.style.overflowY, 'auto', 'scrollable when tall');
  assert.equal(dialog.style.maxHeight, '660px', 'maxHeight bounded by space above trigger (680 - 8 - 12)');
  assert.equal(oswynBtn.getAttribute('aria-expanded'), 'true', 'sets aria-expanded=true while open');

  // 2) Clicking the same composer stat button again toggles the popover closed.
  (oswynBtn._listeners.click || []).forEach((fn) => fn({ currentTarget: oswynBtn, preventDefault() {}, stopPropagation() {} }));
  assert.equal(doc.querySelector('[data-oswyn-detail="1"]'), null, 'second click closes popover');
  assert.equal(oswynBtn.getAttribute('aria-expanded'), 'false', 'resets aria-expanded=false on close');
});



