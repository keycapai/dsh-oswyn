#!/usr/bin/env node
/**
 * Generate publication-grade SVG figures for OSWYN v2.5 paper.
 *
 * Figures 2 and 3 replay the measured constants from
 * paper/data/v25/exp1-turbo-replay-livecal.json (212 tok/s, r = 1).
 * Call-first (Turbo) mode replaces R_{t-1} at the same point as standard mode,
 * so it carries no extra cache penalty.
 */
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.join(process.cwd(), 'paper', 'data', 'v25');
const figDir = path.join(process.cwd(), 'paper', 'figures');
fs.mkdirSync(figDir, { recursive: true });

const live = JSON.parse(fs.readFileSync(path.join(dataDir, 'exp1-turbo-replay-livecal.json'), 'utf8'));
const TOK_PER_SEC = 212;

const rowOf = (sweep, wl, policy) =>
  live.matrix.find(
    (r) => r.sweep === sweep && r.decodeTokPerSec === TOK_PER_SEC && r.workload === wl && r.policy === policy
  );
const thinkRow = (tr, policy) =>
  live.matrix.find(
    (r) => r.sweep === 'thinking_ratio' && r.decodeTokPerSec === TOK_PER_SEC && r.thinkingRatio === tr && r.policy === policy
  );

// ── Figure 1: Pipeline Timeline (Standard vs Turbo-Strict vs Turbo-Optimistic) ──
const fig1 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 320" width="880" height="320" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', sans-serif">
  <rect width="880" height="320" fill="#ffffff" rx="10"/>
  <text x="24" y="34" font-size="16" font-weight="700" fill="#0f172a">图 1 · OSWYN v2.5 单步流水线时序对比（Standard vs Turbo-Strict vs Turbo-Optimistic）</text>
  <text x="24" y="54" font-size="11.5" fill="#64748b">假设单步 TTFT=1.6s，调用生成=0.4s，总结生成=1.1s，工具执行=1.2s（标准 SWE 工具）</text>

  <!-- Legend -->
  <g transform="translate(24,68)" font-size="11" fill="#334155">
    <rect x="0" y="0" width="14" height="12" rx="2" fill="#94a3b8"/><text x="19" y="10">TTFT 预填充</text>
    <rect x="108" y="0" width="14" height="12" rx="2" fill="#f59e0b"/><text x="127" y="10">result-summary 生成</text>
    <rect x="262" y="0" width="14" height="12" rx="2" fill="#3b82f6"/><text x="281" y="10">tool_call 生成</text>
    <rect x="378" y="0" width="14" height="12" rx="2" fill="#10b981"/><text x="397" y="10">工具执行（并行重叠）</text>
    <rect x="536" y="0" width="14" height="12" rx="2" fill="#ef4444"/><text x="555" y="10">延迟失效风险</text>
  </g>

  <!-- Row 1: Standard -->
  <g transform="translate(24,104)">
    <text x="0" y="18" font-size="12.5" font-weight="700" fill="#0f172a">Standard (v2.4)</text>
    <text x="0" y="34" font-size="10.5" fill="#64748b">先总结 → 后调用（串行）</text>
    <g transform="translate(170,2)">
      <rect x="0" y="0" width="192" height="32" rx="4" fill="#94a3b8"/><text x="96" y="20" text-anchor="middle" font-size="11" fill="#fff" font-weight="600">TTFT 1.6s</text>
      <rect x="194" y="0" width="132" height="32" rx="4" fill="#f59e0b"/><text x="260" y="20" text-anchor="middle" font-size="11" fill="#fff" font-weight="600">Summary 1.1s</text>
      <rect x="328" y="0" width="48" height="32" rx="4" fill="#3b82f6"/><text x="352" y="20" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="600">Call</text>
      <rect x="378" y="0" width="144" height="32" rx="4" fill="#10b981"/><text x="450" y="20" text-anchor="middle" font-size="11" fill="#fff" font-weight="600">Tool Exec 1.2s</text>
      <text x="534" y="20" font-size="12" font-weight="700" fill="#0f172a">总计 4.3s</text>
    </g>
  </g>

  <!-- Row 2: Turbo-Strict -->
  <g transform="translate(24,166)">
    <text x="0" y="18" font-size="12.5" font-weight="700" fill="#2563eb">Turbo-Strict (v2.5)</text>
    <text x="0" y="34" font-size="10.5" fill="#64748b">先调用 → 总结并行 → 等待落盘</text>
    <g transform="translate(170,2)">
      <rect x="0" y="0" width="192" height="44" rx="4" fill="#94a3b8"/><text x="96" y="26" text-anchor="middle" font-size="11" fill="#fff" font-weight="600">TTFT 1.6s</text>
      <rect x="194" y="0" width="48" height="44" rx="4" fill="#3b82f6"/><text x="218" y="26" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="600">Call</text>
      <!-- Overlapped tracks -->
      <rect x="244" y="0" width="144" height="20" rx="3" fill="#10b981"/><text x="316" y="14" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="600">Tool Exec 1.2s</text>
      <rect x="244" y="24" width="132" height="20" rx="3" fill="#f59e0b"/><text x="310" y="38" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="600">Summary 1.1s (并行隐藏)</text>
      <line x1="388" y1="-4" x2="388" y2="48" stroke="#2563eb" stroke-width="2" stroke-dasharray="3,2"/>
      <text x="400" y="20" font-size="12" font-weight="700" fill="#2563eb">总计 3.2s (−25.6%)</text>
      <text x="400" y="36" font-size="10.5" fill="#475569">R_{t-1} 替换完毕，下次请求干净生效</text>
    </g>
  </g>

  <!-- Row 3: Turbo-Optimistic -->
  <g transform="translate(24,236)">
    <text x="0" y="18" font-size="12.5" font-weight="700" fill="#dc2626">Turbo-Optimistic</text>
    <text x="0" y="34" font-size="10.5" fill="#64748b">快工具场景（Tool 0.2s &lt; Sum 1.1s）</text>
    <g transform="translate(170,2)">
      <rect x="0" y="0" width="192" height="44" rx="4" fill="#94a3b8"/><text x="96" y="26" text-anchor="middle" font-size="11" fill="#fff" font-weight="600">TTFT 1.6s</text>
      <rect x="194" y="0" width="48" height="44" rx="4" fill="#3b82f6"/><text x="218" y="26" text-anchor="middle" font-size="10.5" fill="#fff" font-weight="600">Call</text>
      <rect x="244" y="0" width="28" height="20" rx="3" fill="#10b981"/><text x="258" y="14" text-anchor="middle" font-size="9.5" fill="#fff" font-weight="600">0.2s</text>
      <rect x="276" y="0" width="160" height="20" rx="3" fill="#ef4444" fill-opacity="0.16" stroke="#ef4444" stroke-dasharray="3,2"/>
      <text x="356" y="14" text-anchor="middle" font-size="10" fill="#b91c1c" font-weight="600">提前发送（R_{t-1} 未压缩！）</text>
      <rect x="244" y="24" width="132" height="20" rx="3" fill="#f59e0b"/><text x="310" y="38" text-anchor="middle" font-size="10" fill="#fff" font-weight="600">Summary 迟到 → 下步二次缓存失效</text>
      <text x="448" y="26" font-size="11.5" font-weight="700" fill="#dc2626">缓存命中率 −12.5pp / 费用 +87%（混合负载）</text>
    </g>
  </g>
</svg>`;
fs.writeFileSync(path.join(figDir, 'fig-v25-pipeline-timeline.svg'), fig1);

// ── Figure 2: Latency change vs uncached input tokens (measured constants, 212 tok/s, r = 1) ──
const wlOrder = ['fast_local', 'standard_swe', 'heavy_ci', 'prod_mixed'];
const wlLabels = {
  fast_local: '快速本地 (150ms)',
  standard_swe: '常规 SWE (800ms)',
  heavy_ci: '重型构建 (2500ms)',
  prod_mixed: '生产混合分布'
};

const A_ZERO = 240, A_PX = 12.5, A_GX0 = 152, A_STEP = 205;
const B_ZERO = 512, B_PX = 110 / 900;
const sign = (v) => (v > 0 ? '+' : v < 0 ? '−' : '');

const timeBar = (x, v, fill, ink) => {
  const hgt = Math.max(3, Math.abs(v) * A_PX);
  const y = v <= 0 ? A_ZERO - hgt : A_ZERO;
  const ly = v <= 0 ? y - 8 : A_ZERO + hgt + 15;
  return `<rect x="${x}" y="${y}" width="44" height="${hgt}" rx="4" fill="${fill}"/>` +
    `<text x="${x + 22}" y="${ly}" text-anchor="middle" font-size="11" font-weight="700" fill="${ink}">${sign(v)}${Math.abs(v).toFixed(2)}%</text>`;
};
const tokBar = (x, v, fill) => {
  const hgt = Math.max(3, v * B_PX);
  return `<rect x="${x}" y="${B_ZERO - hgt}" width="34" height="${hgt}" rx="3" fill="${fill}"/>` +
    `<text x="${x + 17}" y="${B_ZERO - hgt - 7}" text-anchor="middle" font-size="8.5" font-weight="700" fill="#334155">${v.toFixed(2)}</text>`;
};

let barsTime = '';
let barsTok = '';
wlOrder.forEach((wl, idx) => {
  const gx = A_GX0 + idx * A_STEP;
  const std = rowOf('workload_non_thinking', wl, 'STANDARD');
  const hyb = rowOf('workload_non_thinking', wl, 'TURBO_HYBRID');
  const opt = rowOf('workload_non_thinking', wl, 'TURBO_OPTIMISTIC');

  barsTime += timeBar(gx - 46, hyb.timeDeltaPct, '#2563eb', '#1e40af') +
    timeBar(gx + 2, opt.timeDeltaPct, '#f97316', '#c2410c') +
    `<text x="${gx}" y="334" text-anchor="middle" font-size="11.5" font-weight="600" fill="#334155">${wlLabels[wl]}</text>`;

  barsTok += tokBar(gx - 56, std.uncachedMTokPerReplay, '#64748b') +
    tokBar(gx - 17, hyb.uncachedMTokPerReplay, '#2563eb') +
    tokBar(gx + 22, opt.uncachedMTokPerReplay, '#f97316') +
    `<text x="${gx}" y="536" text-anchor="middle" font-size="11.5" font-weight="600" fill="#334155">${wlLabels[wl]}</text>`;
});

const fig2 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 560" width="900" height="560" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', sans-serif">
  <rect width="900" height="560" fill="#ffffff" rx="10"/>
  <text x="24" y="30" font-size="15.5" font-weight="700" fill="#0f172a">图 2 · 实测常量重放（212 tok/s, r=1）：不同工具耗时分布下的任务提速与未缓存输入</text>
  <text x="24" y="52" font-size="11.5" fill="#64748b">293 真实会话重放 · 非思考负载 · Turbo-Hybrid 费用 +0.02%（无额外缓存代价）</text>
  <g transform="translate(24, 62)" font-size="11" fill="#334155">
    <rect x="0" y="0" width="12" height="12" rx="2" fill="#64748b"/><text x="16" y="10">Standard</text>
    <rect x="96" y="0" width="12" height="12" rx="2" fill="#2563eb"/><text x="112" y="10">Turbo-Hybrid (等待落盘)</text>
    <rect x="292" y="0" width="12" height="12" rx="2" fill="#f97316"/><text x="308" y="10">Turbo-Optimistic (非阻塞)</text>
  </g>

  <!-- Panel A: task wall-clock change -->
  <text x="24" y="100" font-size="12" font-weight="700" fill="#1e293b">A. 全任务墙钟时长变化（负值 = 更快）</text>
  <line x1="60" y1="240" x2="860" y2="240" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="177.5" x2="860" y2="177.5" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="302.5" x2="860" y2="302.5" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="244" text-anchor="end" font-size="10" fill="#64748b">0%</text>
  <text x="52" y="181.5" text-anchor="end" font-size="10" fill="#64748b">−5%</text>
  <text x="52" y="306.5" text-anchor="end" font-size="10" fill="#64748b">+5%</text>
  ${barsTime}

  <!-- Panel B: uncached input tokens -->
  <text x="24" y="372" font-size="12" font-weight="700" fill="#1e293b">B. 未缓存输入 Token（MTok / 次重放，越低越省）</text>
  <line x1="60" y1="512" x2="860" y2="512" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="475.3" x2="860" y2="475.3" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="438.7" x2="860" y2="438.7" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="402" x2="860" y2="402" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="516" text-anchor="end" font-size="10" fill="#64748b">0</text>
  <text x="52" y="479.3" text-anchor="end" font-size="10" fill="#64748b">300</text>
  <text x="52" y="442.7" text-anchor="end" font-size="10" fill="#64748b">600</text>
  <text x="52" y="406" text-anchor="end" font-size="10" fill="#64748b">900</text>
  <text x="880" y="392" text-anchor="end" font-size="11" fill="#64748b">Turbo-Hybrid 未缓存输入 +0.02% · 费用 +0.02%</text>
  ${barsTok}
</svg>`;
fs.writeFileSync(path.join(figDir, 'fig-v25-latency-vs-tokens.svg'), fig2);

// ── Figure 3: Thinking-mode ablation (measured constants, 212 tok/s, r = 1) ──
const ratios = [0, 0.5, 1.0];
const C_ZERO = 252, C_PX = 14, C_GX0 = 235, C_STEP = 225;
const D_ZERO = 470, D_PX = 26;

const tBar = (x, v, fill, ink) => {
  const hgt = Math.max(3, Math.abs(v) * C_PX);
  return `<rect x="${x}" y="${C_ZERO - hgt}" width="48" height="${hgt}" rx="4" fill="${fill}"/>` +
    `<text x="${x + 24}" y="${C_ZERO - hgt - 8}" text-anchor="middle" font-size="11" font-weight="700" fill="${ink}">${sign(v)}${Math.abs(v).toFixed(2)}%</text>`;
};
const oBar = (x, v, fill, ink) => {
  const hgt = Math.max(3, v * D_PX);
  return `<rect x="${x}" y="${D_ZERO - hgt}" width="48" height="${hgt}" rx="4" fill="${fill}"/>` +
    `<text x="${x + 24}" y="${D_ZERO - hgt - 8}" text-anchor="middle" font-size="11" font-weight="700" fill="${ink}">${v.toFixed(2)}%</text>`;
};

let thinkBars = '';
let omitBars = '';
ratios.forEach((tr, idx) => {
  const gx = C_GX0 + idx * C_STEP;
  const hyb = thinkRow(tr, 'TURBO_HYBRID');
  const pur = thinkRow(tr, 'TURBO_PURE');

  thinkBars += tBar(gx - 52, hyb.timeDeltaPct, '#2563eb', '#1e40af') +
    tBar(gx + 4, pur.timeDeltaPct, '#ef4444', '#b91c1c') +
    `<text x="${gx}" y="274" text-anchor="middle" font-size="12" font-weight="700" fill="#0f172a">思考占比 ${Math.round(tr * 100)}%</text>`;

  omitBars += oBar(gx - 52, pur.summaryOmissionRatePct, '#ef4444', '#b91c1c') +
    oBar(gx + 4, hyb.summaryOmissionRatePct, '#2563eb', '#1e40af') +
    `<text x="${gx}" y="492" text-anchor="middle" font-size="12" font-weight="700" fill="#0f172a">思考占比 ${Math.round(tr * 100)}%</text>`;
});

const fig3 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 520" width="900" height="520" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', sans-serif">
  <rect width="900" height="520" fill="#ffffff" rx="10"/>
  <text x="24" y="30" font-size="15.5" font-weight="700" fill="#0f172a">图 3 · 实测常量重放（212 tok/s）：思考模式消融 —— 时长变化与总结遗漏率</text>
  <text x="24" y="52" font-size="11.5" fill="#64748b">生产混合负载 · r=1 · Turbo-Hybrid 遗漏率恒为 0.00%，Turbo-Pure 在 100% 思考下遗漏 4.23%</text>
  <g transform="translate(24, 62)" font-size="11" fill="#334155">
    <rect x="0" y="0" width="12" height="12" rx="2" fill="#2563eb"/><text x="16" y="10">Turbo-Hybrid (思考自动回退先总结，推荐)</text>
    <rect x="262" y="0" width="12" height="12" rx="2" fill="#ef4444"/><text x="278" y="10">Turbo-Pure (思考期也强行调用优先)</text>
  </g>

  <!-- Panel A: wall-clock change -->
  <text x="24" y="100" font-size="12" font-weight="700" fill="#1e293b">A. 全任务墙钟时长变化（负值 = 更快）</text>
  <line x1="60" y1="252" x2="860" y2="252" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="224" x2="860" y2="224" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="196" x2="860" y2="196" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="168" x2="860" y2="168" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="256" text-anchor="end" font-size="10" fill="#64748b">0%</text>
  <text x="52" y="228" text-anchor="end" font-size="10" fill="#64748b">−2%</text>
  <text x="52" y="200" text-anchor="end" font-size="10" fill="#64748b">−4%</text>
  <text x="52" y="172" text-anchor="end" font-size="10" fill="#64748b">−6%</text>
  ${thinkBars}

  <!-- Panel B: summary omission rate -->
  <text x="24" y="318" font-size="12" font-weight="700" fill="#1e293b">B. 总结遗漏率（越低越安全）</text>
  <line x1="60" y1="470" x2="860" y2="470" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="418" x2="860" y2="418" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="366" x2="860" y2="366" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="474" text-anchor="end" font-size="10" fill="#64748b">0%</text>
  <text x="52" y="422" text-anchor="end" font-size="10" fill="#64748b">2%</text>
  <text x="52" y="370" text-anchor="end" font-size="10" fill="#64748b">4%</text>
  ${omitBars}
</svg>`;
fs.writeFileSync(path.join(figDir, 'fig-v25-thinking-hybrid-ablation.svg'), fig3);

// ── summary ──
const wlOut = {};
wlOrder.forEach((wl) => {
  const std = rowOf('workload_non_thinking', wl, 'STANDARD');
  const hyb = rowOf('workload_non_thinking', wl, 'TURBO_HYBRID');
  const opt = rowOf('workload_non_thinking', wl, 'TURBO_OPTIMISTIC');
  wlOut[wl] = {
    timeHybrid: hyb.timeDeltaPct,
    timeOptimistic: opt.timeDeltaPct,
    tok: [std.uncachedMTokPerReplay, hyb.uncachedMTokPerReplay, opt.uncachedMTokPerReplay],
    usdHybrid: hyb.usdDeltaPct
  };
});
const thOut = ratios.map((tr) => ({
  ratio: tr,
  timeHybrid: thinkRow(tr, 'TURBO_HYBRID').timeDeltaPct,
  timePure: thinkRow(tr, 'TURBO_PURE').timeDeltaPct,
  omitPure: thinkRow(tr, 'TURBO_PURE').summaryOmissionRatePct,
  omitHybrid: thinkRow(tr, 'TURBO_HYBRID').summaryOmissionRatePct
}));
console.log('Generated 3 SVG figures in paper/figures/ (212 tok/s, r=1)');
console.log(JSON.stringify({ tokPerSec: TOK_PER_SEC, workloads: wlOut, thinking: thOut }, null, 1));
