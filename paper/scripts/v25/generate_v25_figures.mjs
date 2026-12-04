#!/usr/bin/env node
/**
 * Generate publication-grade SVG figures for OSWYN v2.5 paper.
 * Reads paper/data/v25/exp1-turbo-replay-benchmark.json & exp2-turbo-pipeline-harness.json.
 */
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.join(process.cwd(), 'paper', 'data', 'v25');
const figDir = path.join(process.cwd(), 'paper', 'figures');
fs.mkdirSync(figDir, { recursive: true });

const exp1 = JSON.parse(fs.readFileSync(path.join(dataDir, 'exp1-turbo-replay-benchmark.json'), 'utf8'));
const exp2 = JSON.parse(fs.readFileSync(path.join(dataDir, 'exp2-turbo-pipeline-harness.json'), 'utf8'));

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
      <text x="448" y="26" font-size="11.5" font-weight="700" fill="#dc2626">缓存命中率 −24.3pp / 费用 +171%</text>
    </g>
  </g>
</svg>`;
fs.writeFileSync(path.join(figDir, 'fig-v25-pipeline-timeline.svg'), fig1);

// ── Figure 2: Latency Reduction vs Uncached Token Delta across Workloads ──
const wlOrder = ['fast_local', 'standard_swe', 'heavy_ci', 'prod_mixed'];
const wlLabels = {
  fast_local: '快速本地 (150ms)',
  standard_swe: '常规 SWE (800ms)',
  heavy_ci: '重型构建 (2500ms)',
  prod_mixed: '生产混合分布'
};
const rows60 = exp1.matrix.filter((r) => r.sweep === 'workload_non_thinking' && r.decodeTokPerSec === 60);

let barsTime = '';
let barsCost = '';
wlOrder.forEach((wl, idx) => {
  const gx = 72 + idx * 188;
  const h = rows60.find((r) => r.workload === wl && r.policy === 'TURBO_HYBRID');
  const o = rows60.find((r) => r.workload === wl && r.policy === 'TURBO_OPTIMISTIC');

  // Time saved % (positive bar height = -timeDeltaPct, max 28%)
  const hSave = Math.max(0, -h.timeDeltaPct);
  const oSave = Math.max(0, -o.timeDeltaPct);
  const hH = (hSave / 28) * 145;
  const oH = (oSave / 28) * 145;

  barsTime += `
    <g transform="translate(${gx}, 0)">
      <rect x="14" y="${195 - hH}" width="44" height="${hH}" rx="4" fill="#2563eb"/>
      <text x="36" y="${189 - hH}" text-anchor="middle" font-size="11" font-weight="700" fill="#1e40af">−${hSave.toFixed(1)}%</text>
      <rect x="68" y="${195 - oH}" width="44" height="${oH}" rx="4" fill="#f97316"/>
      <text x="90" y="${189 - oH}" text-anchor="middle" font-size="11" font-weight="700" fill="#c2410c">−${oSave.toFixed(1)}%</text>
      <text x="63" y="214" text-anchor="middle" font-size="11.5" font-weight="600" fill="#334155">${wlLabels[wl]}</text>
    </g>`;

  // USD delta % (capped display scale at 220%)
  const hUsd = Math.max(0, h.usdDeltaPct);
  const oUsd = Math.max(0, o.usdDeltaPct);
  const hU = (hUsd / 230) * 120;
  const oU = (oUsd / 230) * 120;

  barsCost += `
    <g transform="translate(${gx}, 0)">
      <rect x="14" y="${370 - hU}" width="44" height="${Math.max(4, hU)}" rx="4" fill="#2563eb" fill-opacity="0.82"/>
      <text x="36" y="${364 - hU}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e40af">+${hUsd.toFixed(1)}%</text>
      <rect x="68" y="${370 - oU}" width="44" height="${Math.max(4, oU)}" rx="4" fill="#dc2626" fill-opacity="0.85"/>
      <text x="90" y="${364 - oU}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#b91c1c">+${oUsd.toFixed(1)}%</text>
      <text x="63" y="388" text-anchor="middle" font-size="11.5" font-weight="600" fill="#334155">${wlLabels[wl]}</text>
    </g>`;
});

const fig2 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 420" width="860" height="420" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', sans-serif">
  <rect width="860" height="420" fill="#ffffff" rx="10"/>
  <text x="24" y="30" font-size="15.5" font-weight="700" fill="#0f172a">图 2 · 293 真实会话重放：不同工具耗时分布下的任务提速与成本增幅对比（60 tok/s，非思考）</text>
  <g transform="translate(560, 18)" font-size="11" fill="#334155">
    <rect x="0" y="0" width="12" height="12" rx="2" fill="#2563eb"/><text x="16" y="10">Turbo-Strict (等待落盘)</text>
    <rect x="150" y="0" width="12" height="12" rx="2" fill="#f97316"/><text x="166" y="10">Turbo-Optimistic (非阻塞)</text>
  </g>

  <!-- Panel A: Task Time Reduction -->
  <text x="24" y="54" font-size="12" font-weight="700" fill="#1e293b">A. 全任务墙钟时长降幅（越高越快）</text>
  <line x1="60" y1="195" x2="830" y2="195" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="143" x2="830" y2="143" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="91" x2="830" y2="91" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="199" text-anchor="end" font-size="10" fill="#64748b">0%</text>
  <text x="52" y="147" text-anchor="end" font-size="10" fill="#64748b">10%</text>
  <text x="52" y="95" text-anchor="end" font-size="10" fill="#64748b">20%</text>
  ${barsTime}

  <!-- Panel B: USD Cost Increase -->
  <text x="24" y="244" font-size="12" font-weight="700" fill="#1e293b">B. 全任务费用增幅（越低越省，反映未缓存 Token 与缓存失效代价）</text>
  <line x1="60" y1="370" x2="830" y2="370" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="318" x2="830" y2="318" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="266" x2="830" y2="266" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="374" text-anchor="end" font-size="10" fill="#64748b">0%</text>
  <text x="52" y="322" text-anchor="end" font-size="10" fill="#64748b">+100%</text>
  <text x="52" y="270" text-anchor="end" font-size="10" fill="#64748b">+200%</text>
  ${barsCost}
</svg>`;
fs.writeFileSync(path.join(figDir, 'fig-v25-latency-vs-tokens.svg'), fig2);

// ── Figure 3: Thinking Mode Ablation (Standard vs Turbo-Hybrid vs Turbo-Pure) ──
const thinkRows = exp1.matrix.filter((r) => r.sweep === 'thinking_ratio');
const ratios = [0, 0.5, 1.0];
let thinkBars = '';
ratios.forEach((tr, idx) => {
  const gx = 90 + idx * 245;
  const std = thinkRows.find((r) => r.thinkingRatio === tr && r.policy === 'STANDARD');
  const hyb = thinkRows.find((r) => r.thinkingRatio === tr && r.policy === 'TURBO_HYBRID');
  const pur = thinkRows.find((r) => r.thinkingRatio === tr && r.policy === 'TURBO_PURE');

  const hStd = (std.summaryOmissionRatePct / 25) * 140;
  const hHyb = (hyb.summaryOmissionRatePct / 25) * 140;
  const hPur = (pur.summaryOmissionRatePct / 25) * 140;

  thinkBars += `
    <g transform="translate(${gx}, 0)">
      <rect x="0" y="${230 - hStd}" width="46" height="${Math.max(4, hStd)}" rx="4" fill="#64748b"/>
      <text x="23" y="${223 - hStd}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#475569">${std.summaryOmissionRatePct}%</text>

      <rect x="56" y="${230 - hHyb}" width="46" height="${Math.max(4, hHyb)}" rx="4" fill="#10b981"/>
      <text x="79" y="${223 - hHyb}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#047857">${hyb.summaryOmissionRatePct}%</text>

      <rect x="112" y="${230 - hPur}" width="46" height="${Math.max(4, hPur)}" rx="4" fill="#ef4444"/>
      <text x="135" y="${223 - hPur}" text-anchor="middle" font-size="10.5" font-weight="700" fill="#b91c1c">${pur.summaryOmissionRatePct}%</text>

      <text x="79" y="250" text-anchor="middle" font-size="12" font-weight="700" fill="#0f172a">思考占比 ${Math.round(tr * 100)}%</text>
      <text x="79" y="266" text-anchor="middle" font-size="10" fill="#64748b">Hybrid 提速 ${hyb.timeDeltaPct}% · 费用 ${hyb.usdDeltaPct >= 0 ? '+' : ''}${hyb.usdDeltaPct}%</text>
      <text x="79" y="280" text-anchor="middle" font-size="10" fill="#b91c1c">Pure 提速 ${pur.timeDeltaPct}% · 费用 +${pur.usdDeltaPct}%</text>
    </g>`;
});

const fig3 = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 310" width="840" height="310" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', sans-serif">
  <rect width="840" height="310" fill="#ffffff" rx="10"/>
  <text x="24" y="32" font-size="15.5" font-weight="700" fill="#0f172a">图 3 · 思考模式消融：总结遗忘率、提速与成本权衡（生产混合负载，60 tok/s）</text>
  <g transform="translate(24, 48)" font-size="11" fill="#334155">
    <rect x="0" y="0" width="12" height="12" rx="2" fill="#64748b"/><text x="16" y="10">Standard (始终先总结)</text>
    <rect x="160" y="0" width="12" height="12" rx="2" fill="#10b981"/><text x="176" y="10">Turbo-Hybrid (思考自动回退先总结，推荐)</text>
    <rect x="420" y="0" width="12" height="12" rx="2" fill="#ef4444"/><text x="436" y="10">Turbo-Pure (思考期也强行调用优先)</text>
  </g>
  <line x1="60" y1="230" x2="800" y2="230" stroke="#cbd5e1" stroke-width="1.2"/>
  <line x1="60" y1="174" x2="800" y2="174" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <line x1="60" y1="118" x2="800" y2="118" stroke="#e2e8f0" stroke-dasharray="3,3"/>
  <text x="52" y="234" text-anchor="end" font-size="10" fill="#64748b">0%</text>
  <text x="52" y="178" text-anchor="end" font-size="10" fill="#64748b">10%</text>
  <text x="52" y="122" text-anchor="end" font-size="10" fill="#64748b">20%</text>
  ${thinkBars}
</svg>`;
fs.writeFileSync(path.join(figDir, 'fig-v25-thinking-hybrid-ablation.svg'), fig3);

console.log('Generated 3 SVG figures in paper/figures/: fig-v25-pipeline-timeline.svg, fig-v25-latency-vs-tokens.svg, fig-v25-thinking-hybrid-ablation.svg');
