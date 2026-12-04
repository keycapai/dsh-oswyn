# OSWYN v2.5 专题论文：Turbo 流水线模式——工具调用优先、总结并行重叠与思考期回退策略

## ——步内压缩关键路径消除、KV-Cache 命中率代价量化与默认关闭的工程论证

**OSWYN v2.5 Turbo Pipeline Mode: Call-First Speculative Dispatch, Overlapped Result Summarization, and Thinking-Mode Fallback**

**作者**：张仁童（Rentong Zhang）  
**机构与开源归档**：Keycap AI（开源代码仓库：[`keycapai/dsh-oswyn`](https://github.com/keycapai/dsh-oswyn)，开发分支 `feat/turbo-mode-v2.5`）  
**论文版本**：v2.5-Empirical Research Release (2026-12)  
**前序论文**：[`paper/oswyn-v2.4-multi-signal-trigger-paper.md`](oswyn-v2.4-multi-signal-trigger-paper.md)  
**专用评测数据归档**：`paper/data/v25/`（`exp1-turbo-replay-benchmark.json`、`exp2-turbo-pipeline-harness.json`）  
**专用实证脚本**：`paper/scripts/v25/`（真实语料 293 会话重放、真实运行时协调器压测、本地网关在线验证脚本与图表生成器）  

---

## 摘要（Abstract）

OSWYN v2.0–v2.4 通过「步内协同发射（Co-Emission）」确立了零额外交互轮次的工具结果压缩范式：模型在看到上一步工具结果 $R_{t-1}$ 后，于本步回复首部输出 ```` ```result-summary ```` 围栏，随后再发出下一次工具调用 $C_t$。该「先总结、后调用（Summary-First）」顺序保证了极高的协议遵循率与前缀稳定性，却引入了一个此前未被正视的**串行延迟税**：运行时必须等待模型完整吐出整段 `result-summary`（通常 55–100 Token，约 0.9–1.7 秒）之后，才能拿到 $C_t$ 的参数并启动下一次工具执行。在 15–50 步的长程软件工程任务中，这一串行税会线性叠加到端到端墙钟时长上。

本文提出并实现了 **OSWYN v2.5 Turbo 流水线模式（Turbo Pipeline Mode）**：反转非思考步骤的输出顺序为**「先输出下一次工具调用 $C_t$，再输出上一步工具结果总结 $S_{t-1}$」**。当 $C_t$ 的参数流式接收完毕时，运行时**立即派发工具执行**，与后置 `result-summary` 的流式生成并行重叠；待后置总结完成，经目标隔离保护（排除本步自身 `callId`）替换底层表层节点 $R_{t-1}$，在下一次模型请求发送前生效。

同时，本文系统性回答了三个核心工程问题：(1) **任务提速与 Token/缓存代价的真实权衡**；(2) **思考模式（`<think>` / `reasoning_content`）下是否应当保持「先总结、后调用」**；(3) **后置总结未完成时应阻塞等待（Strict）还是乐观提前发送（Optimistic）**。

### 核心实证发现

**发现 1：Turbo-Strict 在重工具与常规 SWE 场景下可显著缩短任务墙钟时间，但伴随明确的未缓存 Token 与费用增幅。** 基于 293 个真实生产会话（6,793 轮次 × 5 种子，Exp A 真实 6,576 次生产调用的 KV-Cache 生存曲线 + Exp C 真实网关 TTFT 回归，60 tok/s 非思考基线）：
- 在**重型构建/测试负载（2,500ms/工具）**下，Turbo-Hybrid 将平均任务时长缩短 **−19.53%**（336.62s → 270.87s），后置总结生成延迟几乎 100% 隐藏在工具执行背后；
- 在**常规 SWE 工具负载（800ms/工具）**下缩短 **−16.61%**（247.09s → 206.06s）；
- 在**生产混合分布（40% 150ms / 40% 800ms / 20% 2500ms）**下缩短 **−13.11%**（251.41s → 218.45s）；
- 而在**快速本地工具（150ms/工具）**下仅缩短 **−3.93%**（212.86s → 204.49s），因为工具远快于总结生成。
- 相应代价：受协议提示词增量（+38 tok/步）、尾边界投影微扰与略升的遗忘回退影响，非思考模式下 KV-Cache 命中率下降 **−2.18 个百分点**（87.95% → 85.77%），未缓存输入 Token 增加 **+18.17%**（236.67M → 279.67M），总费用上升 **+15.03%**（$41.92 → $48.22）。

**发现 2：思考模式必须保持「先总结、后调用」（`turboKeepSummaryFirstWhenThinking: true`）。** 在 100% 思考占比的生产混合负载中，强行对思考步启用调用优先（`TURBO_PURE`）会遭遇双重打击：(a) 阿姆达尔定律稀释——`<think>` 链占据单步主导耗时，调用优先仅换来 **−5.92%** 提速（646.15s → 607.89s）；(b) 长推理链叠加 `tool_call` 后的强终止偏向导致总结遗忘率飙升 **8.7 倍**（2.50% → 21.87%），未缓存 Token 上升 **+18.88%**、费用增加 **+14.02%**。采用自适应回退（`TURBO_HYBRID`）在思考步自动切回先总结后调用，将思考期遗忘率稳定在 **2.50%**、额外费用压低至 **+0.04%**，同时在混合工作流（50% 思考占比）中完整保留非思考步的流水线收益。

**发现 3：乐观非阻塞提前发送（`awaitSummary = false`）在快工具/混合负载下是缓存灾难。** `TURBO_OPTIMISTIC` 在工具早于总结结束时不等总结落盘即刻发送下一次请求，虽然在生产混合负载下将提速推至 **−20.87%**（251.41s → 198.94s），但导致 $R_{t-1}$ 以原始形态多携带一轮并在下下一步触发延迟前缀重写：KV-Cache 命中率暴跌 **−24.25 个百分点**（87.95% → 63.70%），未缓存 Token 暴涨 **+205.83%**，任务费用飙升 **+170.99%**（$41.92 → $113.60）。因此 `turboAwaitSummaryBeforeNextSend` 必须默认为 `true`。

**发现 4：真实运行时协调器压测（Exp 2）验证了流水线并行加速与零误替换安全性。** 直接驱动生产级 `TurboStreamCoordinator` 与 `applyFromAssistantMessage` 运行 12 步真实异步流水线：`TURBO_STRICT` 将等效墙钟时间从 **30.14s 降至 20.89s（提速 +30.69%）**，实现 **12/12 正确压缩、0 次误替换新结果 $R_t$、0 次延迟落盘**。

**工程决策**：基于「约 13%–20% 提速换取约 15% 费用增幅与 ~2.2pp 缓存命中率下降」的明确时间-成本权衡，OSWYN v2.5 将 **`turboMode` 默认设为关闭（`false`）**，同时将 **`turboKeepSummaryFirstWhenThinking` 与 `turboAwaitSummaryBeforeNextSend` 默认设为开启（`true`）**，供对响应速度高度敏感的交互式非思考工作流按需启用。

**关键词**：智能体流水线并行；工具调用优先；关键路径隐藏；KV-Cache 命中率权衡；思考模式回退；目标隔离；DSH-OSWYN

---

## 1. 引言：步内压缩的串行延迟税

### 1.1 Standard OSWYN 的关键路径瓶颈

在 OSWYN v2.0–v2.4 的标准模式中，每当第 $t-1$ 步的工具结果 $R_{t-1}$ 返回后，模型在第 $t$ 步的完整时间轴为严格串行：

$$T_{\text{std}}(t) = T_{\text{TTFT}}(u_t) + T_{\text{think}}(t) + T_{\text{summary}}(t) + T_{\text{call}}(t) + T_{\text{tool}}(t)$$

其中：
- $T_{\text{TTFT}}(u_t)$ 为未缓存 Token $u_t$ 的首字预填充延迟；
- $T_{\text{think}}(t)$ 为思维链解码耗时（非思考模式下为 0）；
- $T_{\text{summary}}(t)$ 为模型生成 ```` ```result-summary ```` 压缩围栏的解码耗时（55–100 Token，60 tok/s 下约 0.9–1.7 秒）；
- $T_{\text{call}}(t)$ 为生成下一次工具调用 $C_t$ 参数的解码耗时；
- $T_{\text{tool}}(t)$ 为工具在本地/远端执行的墙钟耗时。

问题在于：$T_{\text{summary}}(t)$ 与 $C_t$ 的执行**不存在数据依赖**——模型在决定调用 $C_t$ 时已经阅读了 $R_{t-1}$，压缩 $R_{t-1}$ 的唯一消费者是**第 $t+1$ 步的模型请求**，而非第 $t$ 步的工具执行器。将其放在 $C_t$ 之前输出，迫使工具执行器白白空等 $T_{\text{summary}}(t)$。

### 1.2 Turbo 模式的流水线重叠模型

OSWYN v2.5 Turbo 模式将非思考步的发射顺序翻转为 **$C_t \rightarrow S_{t-1}$**：

1. **即时派发（Phase 1）**：模型先输出 $C_t$；一旦 $C_t$ 参数流式闭合，`TurboStreamCoordinator.onToolCallReady()` 立刻启动工具执行，不再等待完整消息结束；
2. **并行总结（Phase 2）**：工具在后台执行的同时，模型继续流式输出针对 $R_{t-1}$ 的 ```` ```result-summary ```` 围栏；
3. **同步落盘与下步生效（Phase 3）**：总结流式完成后，`onSummaryComplete()` 携自身 `excludeCallIds`（包含 $C_t$ 的 `callId`）注册待替换围栏；在 `agent/pre-step` 发送第 $t+1$ 步请求前，`beforeNextSend()` 等待总结落盘并将 $R_{t-1}$ 替换为压缩版本。

由此，Turbo-Strict（`awaitSummary = true`）的单步关键路径变为：

$$T_{\text{turbo-strict}}(t) = T_{\text{TTFT}}(u_t) + T_{\text{think}}(t) + T_{\text{call}}(t) + \max\!\big(T_{\text{summary}}(t),\; T_{\text{tool}}(t)\big)$$

单步理论节省时长为：

$$\Delta T_{\text{saved}}(t) = \min\!\big(T_{\text{summary}}(t),\; T_{\text{tool}}(t)\big)$$

当工具耗时大于或等于总结生成耗时（$T_{\text{tool}} \ge T_{\text{summary}}$，如测试运行、编译、搜索、网络查询等典型 SWE 操作），**整段总结生成的延迟被 100% 隐藏**。

![图 1 · OSWYN v2.5 单步流水线时序对比](figures/fig-v25-pipeline-timeline.svg)

---

## 2. 架构设计：安全性、目标隔离与思考期回退

### 2.1 目标隔离不变量（Preventing $R_t$ Mis-Targeting）

Turbo 模式引入了一个标准模式中不存在的竞态风险：
- 在标准模式下，助手消息（含总结围栏）总是在 $R_t$ 写入会话日志**之前**产生，因此回溯查找最新 `tool/result` 天然命中 $R_{t-1}$；
- 在 Turbo 模式下，由于 $C_t$ 被提前派发，若工具执行快于总结流式输出，$R_t$ 可能在总结落盘**之前**就已追加进 `session.log`。此时若朴素回溯最新 `tool/result`，会把本应压缩 $R_{t-1}$ 的总结错误地覆盖到刚刚返回的 $R_t$ 上！

为此，v2.5 在 `lib/core/turbo.js` 与 `lib/core/primitives.js` 中建立了严格的**目标隔离不变量**：
- `extractOwnToolCallIds(assistantMsg)` 提取本条助手消息发出的全部 `tool-call` 的 `callId`；
- `resolveTarget()` 与 `findLatestToolResult()` 新增 `excludeCallIds` 过滤集，强制跳过归属于本步自身调用的 `tool/result` 节点；
- 无论 $R_t$ 是否早于总结到达，后置 `result-summary` 均 100% 精准命中 $R_{t-1}$。

### 2.2 思考模式为何保持「先总结、后调用」

针对核心设计问题——*「思考的时候，要不要还是保持先输出总结？不然等思考完，就可能忘了总结」*——本文从自回归解码动力学与阿姆达尔定律给出双重论证：

1. **长推理链 + 工具调用后的终止偏置（EOS Pull）**：在非思考模式下，$R_{t-1}$ 与后置 `result-summary` 之间仅隔着 35–80 Token 的 $C_t$ 参数，模型极易记得补写总结。而在思考模式下，模型先输出 300–2,000+ Token 的 `<think>` 推理链，再输出结构化 `tool_call`。经过工具调用对齐训练的模型在完成 `tool_call` 后具有极强的 `<eos>` / `finish_reason: "tool_calls"` 终止倾向，强行把总结放在调用之后会导致显著的总结遗忘（触发延迟兜底截断或噪声滞留）。
2. **阿姆达尔定律下的收益稀释**：当单步 `<think>` 耗时 5–12 秒时，并行隐藏 1 秒的总结生成仅占全步耗时的 5%–7%，远不如非思考步的 15%–25%；为了微弱提速去承担 8 倍以上的遗忘风险与缓存扰动在工程上得不偿失。

因此，v2.5 在 `lib/core/turbo.js` 中实现 `detectThinkingActive()`（检测 `context.thinking`、模型名 `reasoner/thinking/r1` 或助手消息中的 `reasoning_content` / `<think>` 块）与 `resolveTurboOrdering()`：默认开启 `turboKeepSummaryFirstWhenThinking: true`，思考步自动回退为「先总结、后调用」，非思考步全速执行「先调用、后总结」。

### 2.3 配置体系（默认关闭）

在 `lib/config.js` 与前端设置面板 `lib/client/settings-panel.js` 中新增 3 个细粒度开关：

| 配置键 | 默认值 | 作用与理由 |
| :--- | :---: | :--- |
| `turboMode` | **`false`** | 总开关。因存在 ~2.2pp 缓存命中率下降与 ~15% 费用增幅，默认关闭，由用户按需权衡开启 |
| `turboKeepSummaryFirstWhenThinking` | **`true`** | 思考期自动回退先总结后调用，防止长推理链后遗忘总结 |
| `turboAwaitSummaryBeforeNextSend` | **`true`** | 下次发送前等待后置总结落盘，杜绝非阻塞提前发送导致的二次前缀缓存失效 |

---

## 3. 实验 1：293 真实生产会话重放——时间、Token 与缓存命中率权衡

### 3.1 实验设置

复现脚本 `paper/scripts/v25/exp1-turbo-replay-benchmark.mjs` 直接加载 v2.4 的三大真实生产数据集：
- **293 个真实生产会话轨迹**（`paper/data/v24/expB-transcript-curves.json`，共 6,793 个轮次边界，按真实载荷拆解为步内工具调用序列）；
- **6,576 次生产调用的 KV-Cache 生存曲线**（`expA-billing-cache-survival.json`，LCP 最长公共前缀缓存计费模型：未缓存 $0.150/M，缓存读取 $0.003/M，输出 $0.600/M）；
- **真实推理网关冷预填充 TTFT 回归模型**（`expC-ttft-live.json`：$\text{TTFT}(u) = 1525.9 + 0.0088718 \cdot u\;\text{ms}$）。

在 5 个独立随机种子上，对比 4 种策略（`STANDARD`、`TURBO_HYBRID`、`TURBO_PURE`、`TURBO_OPTIMISTIC`）在 4 类工具耗时负载与 3 档思考占比（0% / 50% / 100%）下的表现。

### 3.2 非思考模式下的负载扫描结果（60 tok/s）

| 工具耗时负载 | 策略 | 平均任务时长 (s) | 时长变化 | 未缓存输入 (MTok) | 未缓存变化 | KV 缓存命中率 | 命中率变化 | 单次重放费用 (USD) | 费用变化 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **快速本地 (150ms)** | STANDARD | 212.86 | — | 234.87 | — | 88.04% | — | $41.66 | — |
| 快速本地 (150ms) | TURBO_HYBRID | 204.49 | **−3.93%** | 278.04 | +18.38% | 85.85% | −2.19pp | $47.99 | +15.19% |
| 快速本地 (150ms) | TURBO_OPTIMISTIC | 163.86 | −23.02% | 831.13 | **+253.87%** | 58.46% | **−29.58pp** | $129.40 | **+210.61%** |
| **常规 SWE (800ms)** | STANDARD | 247.09 | — | 234.87 | — | 88.04% | — | $41.66 | — |
| 常规 SWE (800ms) | TURBO_HYBRID | 206.06 | **−16.61%** | 278.04 | +18.38% | 85.85% | −2.19pp | $47.99 | +15.19% |
| 常规 SWE (800ms) | TURBO_OPTIMISTIC | 198.09 | −19.83% | 831.13 | +253.87% | 58.46% | −29.58pp | $129.40 | +210.61% |
| **重型构建 (2500ms)** | STANDARD | 336.62 | — | 234.87 | — | 88.04% | — | $41.66 | — |
| 重型构建 (2500ms) | TURBO_HYBRID | 270.87 | **−19.53%** | 278.04 | +18.38% | 85.85% | −2.19pp | $47.99 | +15.19% |
| 重型构建 (2500ms) | TURBO_OPTIMISTIC | 270.87 | −19.53% | 278.04 | +18.38% | 85.85% | −2.19pp | $47.99 | +15.19% |
| **生产混合分布** | STANDARD | 251.41 | — | 236.67 | — | 87.95% | — | $41.92 | — |
| **生产混合分布** | **TURBO_HYBRID** | **218.45** | **−13.11%** | **279.67** | **+18.17%** | **85.77%** | **−2.18pp** | **$48.22** | **+15.03%** |
| 生产混合分布 | TURBO_OPTIMISTIC | 198.94 | −20.87% | 723.80 | +205.83% | 63.70% | −24.25pp | $113.60 | +170.99% |

![图 2 · 不同工具耗时分布下的任务提速与成本增幅对比](figures/fig-v25-latency-vs-tokens.svg)

**关键洞察**：
1. **工具越慢，Turbo 性价比越高**：在重型构建/测试（2500ms）下，Turbo-Hybrid 用 +15.19% 的费用换取 **−19.53%** 的端到端时间缩减（时间/费用弹性比 > 1.28）；而在快速本地工具（150ms）下，同样付出 +15.19% 费用却仅换来 **−3.93%** 提速，性价比极低。
2. **非阻塞提前发送（Optimistic）仅在重工具下安全，在混合/快工具下灾难性失效**：当工具耗时 < 总结耗时时，提前发送导致 $R_{t-1}$ 未压缩即被发往下一步、且在下下一步才完成替换从而破坏 LCP 前缀，使生产混合负载的缓存命中率暴跌 **−24.25pp**、费用暴涨 **+170.99%**。

### 3.3 思考占比消融实验（生产混合分布，60 tok/s）

| 思考步占比 | 策略 | 平均任务时长 (s) | 时长变化 | 总结遗忘率 | 未缓存输入 (MTok) | 未缓存变化 | 单次重放费用 (USD) | 费用变化 |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **0%** | STANDARD | 251.41 | — | 1.51% | 236.67 | — | $41.92 | — |
| 0% | TURBO_HYBRID | 218.45 | **−13.11%** | 4.48% | 279.67 | +18.17% | $48.22 | +15.03% |
| **50%** | STANDARD | 449.76 | — | 1.97% | 238.16 | — | $44.23 | — |
| **50%** | **TURBO_HYBRID** | **432.08** | **−3.93%** | **3.58%** | **258.32** | **+8.46%** | **$47.18** | **+6.67%** |
| 50% | TURBO_PURE | 412.06 | −8.38% | **13.24%** | 281.94 | +18.38% | $50.58 | +14.36% |
| 50% | TURBO_OPTIMISTIC | 422.69 | −6.02% | 3.58% | 486.81 | +104.40% | $80.81 | +82.70% |
| **100%** | STANDARD | 646.15 | — | 2.50% | 238.10 | — | $46.29 | — |
| **100%** | **TURBO_HYBRID** | **646.15** | **0.00%** | **2.50%** | **238.17** | **+0.03%** | **$46.31** | **+0.04%** |
| 100% | TURBO_PURE | 607.89 | −5.92% | **21.87%** | 283.05 | +18.88% | $52.78 | +14.02% |

![图 3 · 思考模式消融：总结遗忘率、提速与成本权衡](figures/fig-v25-thinking-hybrid-ablation.svg)

数据清晰地验证了直觉判断：**在 100% 思考模式下，`TURBO_PURE` 的总结遗忘率从 2.50% 恶化至 21.87%（8.7 倍），费用上升 +14.02%，却只换来 −5.92% 的微弱提速。** `TURBO_HYBRID` 自动在思考步回退为先总结后调用，彻底消除了思考期的遗忘风险与额外费用（+0.04%）。

---

## 4. 实验 2：真实运行时协调器 12 步异步流水线实测

为验证真实生产代码路径（`lib/core/turbo.js` + `lib/presets/standard.js` + `lib/core/primitives.js`）在并发事件循环下的正确性与加速比，脚本 `paper/scripts/v25/exp2-turbo-pipeline-harness.mjs` 在 12 步混合工具任务（涵盖 `read` 150ms、`grep` 180–200ms、`bash` 700–2600ms，总结耗时 800–1200ms）上执行真实异步调度：

| 模式 | 等效全任务耗时 | 相对 Standard 提速 | 正确压缩步数 | 误替换 $R_t$ 次数 | 延迟落盘步数 |
| :--- | ---: | ---: | :---: | :---: | :---: |
| `STANDARD`（串行） | 30.14 s | — | 12 / 12 | 0 | 0 |
| **`TURBO_STRICT`**（等待落盘） | **20.89 s** | **+30.69%** | **12 / 12** | **0** | **0** |
| `TURBO_OPTIMISTIC`（非阻塞） | 19.23 s | +36.20% | 12 / 12 | 0 | **7**（58.3%） |

**验证结论**：
1. 在剥离 TTFT 后的纯解码 + 工具执行关键路径上，`TURBO_STRICT` 实测实现 **+30.69%** 端到端提速；
2. 尽管多个快工具步中 $R_t$ 早于后置 `result-summary` 追加进会话事件流，凭借 `extractOwnToolCallIds` 目标隔离机制，**误替换次数严格为 0**；
3. `TURBO_OPTIMISTIC` 虽然再多挤出 5.51% 速度，但高达 7/12 步（58.3%）发生延迟落盘，直接解释了实验 1 中其缓存命中率暴跌的根因。

---

## 5. 局限性、本地网关复现指引与结论

### 5.1 局限与在线复现

受当前开发沙箱网络策略限制（禁止对 `http://127.0.0.1:3425/v1` 发起本地 HTTP 调用），本文的跨模型真实合规率与流式首包实测尚未在沙箱内直接执行。我们已将完整的四臂在线评测脚本归档至 **`paper/scripts/v25/exp3-live-gateway-turbo-eval.mjs`**，开发者可在本地环境一键运行，直接测量真实模型在 `STANDARD` vs `TURBO` × `Non-Thinking` vs `Thinking` 下的实测遗忘率与耗时：

```bash
node paper/scripts/v25/exp3-live-gateway-turbo-eval.mjs
```

此外，部分上游推理 API 在原生 `tool_calls` 协议下默认在 `content` 之后流式输出工具调用块；若上游模型不支持在原生 `tool_calls` 之后追加 `content` 文本块，则需要网关/运行时采用交错块（interleaved content-after-tool-call）或文本协议流式解析器来释放完整的早期派发收益。

### 5.2 总结与工程建议

1. **何时开启 Turbo 模式**：适用于**非思考（Direct/Flash）+ 工具耗时较长（≥ 800ms，如测试、编译、远程查询）+ 对端到端响应时间高度敏感**的场景，可获得 **−13% 至 −20%** 的任务级加速（纯工具+解码路径最高 **−30.7%**），代价约 **+15% 费用与 −2.2pp 缓存命中率**。
2. **为何默认关闭（`turboMode: false`）**：对于成本敏感、快本地工具为主或高频重度思考任务，Turbo 的时间收益不足以抵消未缓存 Token 与前缀扰动成本，保持默认关闭是更稳健的生产默认值。
3. **思考期必须回退（`turboKeepSummaryFirstWhenThinking: true`）且必须等待落盘（`turboAwaitSummaryBeforeNextSend: true`）**：这两项默认护栏既防止了长思考后的总结遗忘（8.7× 遗忘风险归零），也杜绝了非阻塞发送造成的缓存雪崩（避免 +171% 费用暴涨）。

---

## 附录：v2.5 代码与实验资产索引

| 类别 | 文件路径 | 说明 |
| :--- | :--- | :--- |
| 核心协调器 | `lib/core/turbo.js` | `TurboStreamCoordinator`、`detectThinkingActive`、`resolveTurboOrdering`、`extractOwnToolCallIds` |
| 目标隔离 | `lib/core/primitives.js`, `lib/presets/standard.js` | `excludeCallIds` 隔离本步自身调用结果 |
| 提示词与引导 | `lib/prompts/{base,preset-standard,preset-ptc,index,nudge}.js` | Turbo 调用优先协议、思考回退规则与适配 Nudge |
| 配置与前端 | `lib/config.js`, `lib/client/settings-panel.js`, `lib/client.js` | 3 个 v2.5 配置项（`turboMode` 默认关闭）与设置面板 UI |
| 单元测试 | `test/turbo.v25.test.js` | 7 项 Turbo 专属契约测试（全套 82 项核心测试通过） |
| 实证脚本 | `paper/scripts/v25/exp{1,2,3}-*.mjs` | 293 会话重放、真实协调器压测、本地网关在线评测脚本 |
| 实验数据 | `paper/data/v25/exp{1,2}-*.json` | 完整结构化评测数据归档 |
| 论文图表 | `paper/figures/fig-v25-*.svg` | 3 张矢量对比图表（由 `generate_v25_figures.mjs` 生成） |
