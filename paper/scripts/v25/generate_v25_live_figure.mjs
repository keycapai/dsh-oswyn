#!/usr/bin/env node
/**
 * OSWYN v2.5 · measured-results figure (fig-v25-live-measured.svg).
 *
 * Left  : wall-clock delta by tool duration, from exp3-derived-primary-il.json (interleaved).
 * Right : model vs measurement on the same workload set. The model replays the measured
 *         constants (212 tok/s, r = 1) from exp1-turbo-replay-livecal.json; the measurement
 *         is the non-thinking telemetry arm. Call-first mode carries no extra cache penalty.
 */
import fs from 'node:fs';

const derived = JSON.parse(fs.readFileSync('paper/data/v25/exp3-derived-primary-il.json', 'utf8'));
const live = JSON.parse(fs.readFileSync('paper/data/v25/exp1-turbo-replay-livecal.json', 'utf8'));

const W = 1200, H = 520;
const FONT = 'PingFang SC, Helvetica Neue, Arial, sans-serif';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const pick = (mode, key) => {
  const row = derived.reconstruct.find((r) => r.mode === mode && r.workloadLabel.includes(key));
  return row ? row.deltaPct : 0;
};
const cats = [
  ['150ms', '150', 'fast_local'],
  ['800ms', '800', 'standard_swe'],
  ['2500ms', '2500', 'heavy_ci'],
  ['混合', '混合', 'prod_mixed']
];
const nonThink = cats.map(([, k]) => pick('NON_THINK', k));
const think = cats.map(([, k]) => pick('THINK', k));
const model = cats.map(([, , wl]) => {
  const row = live.matrix.find(
    (r) => r.sweep === 'workload_non_thinking' && r.decodeTokPerSec === 212 && r.policy === 'TURBO_HYBRID' && r.workload === wl
  );
  return row ? row.timeDeltaPct : 0;
});

// ---------- panel A ----------
const AX = 70, AW = 500, AY = 100, AH = 330;
const yMin = -20, yMax = 20;
const ax = (i) => AX + (AW / (cats.length - 1)) * i;
const ay = (v) => AY + AH - ((v - yMin) / (yMax - yMin)) * AH;
const parts = [];
parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff"/>`);
parts.push(`<text x="${AX}" y="46" font-size="17" font-weight="600" fill="#0f172a">实测墙钟变化（负值 = Turbo 更快）</text>`);
parts.push(`<text x="${AX}" y="68" font-size="12" fill="#64748b">逐轮交替 · 96 次请求 · 24 步累计</text>`);

for (let v = yMin; v <= yMax; v += 10) {
  parts.push(`<line x1="${AX}" y1="${ay(v)}" x2="${AX + AW}" y2="${ay(v)}" stroke="#e2e8f0"/>`);
  parts.push(`<text x="${AX - 8}" y="${ay(v) + 4}" font-size="11" text-anchor="end" fill="#94a3b8">${v > 0 ? '+' : ''}${v}%</text>`);
}
parts.push(`<line x1="${AX}" y1="${ay(0)}" x2="${AX + AW}" y2="${ay(0)}" stroke="#475569" stroke-width="1.4"/>`);
cats.forEach(([label], i) => parts.push(`<text x="${ax(i)}" y="${AY + AH + 24}" font-size="12" text-anchor="middle" fill="#334155">${esc(label)}</text>`));

const series = [['非思考', nonThink, '#2563eb'], ['思考', think, '#f97316']];
for (const [name, vals, color] of series) {
  parts.push(`<polyline fill="none" stroke="${color}" stroke-width="2.4" points="${vals.map((v, i) => `${ax(i)},${ay(v)}`).join(' ')}"/>`);
  vals.forEach((v, i) => {
    parts.push(`<circle cx="${ax(i)}" cy="${ay(v)}" r="4.2" fill="${color}"/>`);
    const lx = i === 0 ? ax(i) + 16 : ax(i);
    const anchor = i === 0 ? 'start' : 'middle';
    const ly = i === 0 ? ay(v) + 4 : ay(v) + (v >= 0 ? -12 : 20);
    parts.push(`<text x="${lx}" y="${ly}" font-size="12" font-weight="600" text-anchor="${anchor}" fill="${color}">${v > 0 ? '+' : ''}${v.toFixed(1)}%</text>`);
  });
  parts.push(`<text x="${AX + 318}" y="${AY + 16 + (name === '思考' ? 20 : 0)}" font-size="13" fill="${color}">● ${name}</text>`);
}

// ---------- panel B ----------
const BX = 670, BW = 460, BY = 100, BH = 330;
const bYMin = -16, bYMax = 2;
const bx = (i) => BX + 40 + ((BW - 80) / (cats.length - 1)) * i;
const by = (v) => BY + BH - ((v - bYMin) / (bYMax - bYMin)) * BH;
parts.push(`<text x="${BX}" y="46" font-size="17" font-weight="600" fill="#0f172a">模型 vs 实测：同一组负载的墙钟变化</text>`);
parts.push(`<text x="${BX}" y="68" font-size="12" fill="#64748b">模型 = 实测常量重放（212 tok/s, r=1）· 实测 = 生产遥测墙钟</text>`);
for (let v = bYMin; v <= bYMax; v += 2) {
  parts.push(`<line x1="${BX}" y1="${by(v)}" x2="${BX + BW}" y2="${by(v)}" stroke="#e2e8f0"/>`);
  parts.push(`<text x="${BX - 8}" y="${by(v) + 4}" font-size="11" text-anchor="end" fill="#94a3b8">${v > 0 ? '+' : ''}${v}%</text>`);
}
parts.push(`<line x1="${BX}" y1="${by(0)}" x2="${BX + BW}" y2="${by(0)}" stroke="#475569" stroke-width="1.4"/>`);
cats.forEach(([label], i) => parts.push(`<text x="${bx(i)}" y="${BY + BH + 24}" font-size="12" text-anchor="middle" fill="#334155">${esc(label)}</text>`));

const bSeries = [['实测（非思考）', nonThink, '#2563eb'], ['模型（212 tok/s, r=1）', model, '#7c3aed']];
bSeries.forEach(([name, vals, color], si) => {
  parts.push(`<polyline fill="none" stroke="${color}" stroke-width="2.4" points="${vals.map((v, i) => `${bx(i)},${by(v)}`).join(' ')}"/>`);
  vals.forEach((v, i) => {
    parts.push(`<circle cx="${bx(i)}" cy="${by(v)}" r="4.2" fill="${color}"/>`);
    const ly = si === 0 ? by(v) + 18 : by(v) - 11;
    parts.push(`<text x="${bx(i)}" y="${ly}" font-size="11.5" font-weight="600" text-anchor="middle" fill="${color}">${v > 0 ? '+' : ''}${v.toFixed(2)}%</text>`);
  });
  parts.push(`<text x="${BX + (si === 0 ? 0 : 190)}" y="90" font-size="12.5" fill="${color}">● ${esc(name)}</text>`);
});

const mixGap = Math.abs(model[3] - nonThink[3]).toFixed(1);
const fastGap = Math.abs(model[0] - nonThink[0]).toFixed(1);
parts.push(`<text x="${BX}" y="${H - 26}" font-size="11.5" fill="#64748b">模型与实测在混合档只差 ${mixGap}pp；模型未建模派发后尾巴，故 150ms 档高估 ${fastGap}pp。</text>`);

const svg = `<?xml version="1.0" encoding="UTF-8"?>` +
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">` +
  parts.join('') + '</svg>';
fs.writeFileSync('paper/figures/fig-v25-live-measured.svg', svg);

// self-check
const back = fs.readFileSync('paper/figures/fig-v25-live-measured.svg', 'utf8');
const ok = back.startsWith('<?xml') && back.includes('viewBox="0 0 1200 520"') && back.trim().endsWith('</svg>');
console.log(JSON.stringify({ ok, bytes: back.length, nonThink, think, model, mixGap, fastGap }, null, 1));
if (!ok) process.exit(1);
