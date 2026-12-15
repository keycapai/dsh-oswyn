/**
 * dsh-oswyn/config — Config schema (schemastery) + live resolved view.
 *
 * Pure module: imports only @deepseek-ai/schemastery. No node:fs, no ctx.
 *
 * @module dsh-oswyn/config
 */

import z from '@deepseek-ai/schemastery';

/** Symbol the config runtime stamps on every volatile reference. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');

/** Frozen default set — the single source of defaults for every consumer. */
export const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  autoApply: true,
  replySummaryEnabled: true,
  hideReplySummaryInUi: true,
  nudgeEnabled: true,
  nudgeThresholdChars: 600,
  nudgeThresholdLines: 18,
  nudgeErrorThresholdChars: 300,
  nudgeErrorThresholdLines: 10,
  adaptiveNudgeEnabled: true,
  uncompressedStepThreshold: 2,
  accumulatedPayloadThreshold: 2000,
  cooldownSteps: 2,
  minChars: 600,
  coldStartSteps: 2,
  deepHorizonTurns: 8,
  verbose: false,
  badgeEnabled: true,
  // Ratio chip next to the composer's context meter (click = detail popover).
  contextRatioBadge: true,
  // Separate OSWYN detail popover on the composer ratio pill, and per-turn stats.
  contextRatioDetail: true,
  perTurnStats: true,
  // Dedicated inline "已轮次蒸馏" chip above each distilled turn's footer.
  deepTurnBadge: true,
  // Automatic (non-prompted) tool-output compression is OFF by design: reading
  // code files must stay resident in context. The agent decides via fences; OSWYN
  // only nudges. Kept as an opt-in knob.
  autoCompress: false,
  // Tiered fallback: protection-list mode. Every tool is auto-compressed
  // unless it is listed in autoCompressTieredProtectedTools (run_code is protected
  // by default and can never be auto-compressed by this fallback).
  autoCompressTiered: true,
  // PTC-specific envelope compressor: compresses the aggregate run_code result
  // per subcall while keeping run_code out of the generic auto-compress list.
  autoCompressPtcSubcalls: true,
  // Safety valve for mixed PTC (protected subcall like `read` + noisy `bash`/`grep`):
  // when the outer output exceeds this char threshold, allow prefix truncation only
  // (never destructive replace/discard; 0 disables override).
  autoCompressPtcProtectedOverflowChars: 16000,
  // Failed calls are automatically discarded at the next step (switchable).
  autoDiscardFailed: true,
  // Tools in this list are always discarded regardless of output length.
  // validate_dsh_ui is intentionally included by default; remove it in Settings if desired.
  autoDiscardTools: Object.freeze(['validate_dsh_ui']),
  autoCompressTieredProtectedTools: Object.freeze([
    'run_code', 'read', 'write', 'edit', 'apply_patch', 'notebook',
    'read_image', 'todo_write', 'ask_user_question', 'skill', 'tool_search',
    'tool_result_recall', 'history_recall', 'oswyn_stats', 'oswyn_protect_tool',
    'create_goal', 'update_goal', 'get_goal', 'create_worktree',
    'exit_plan_mode', 'list_agents', 'spawn_teammate', 'send_message',
    'interrupt_agent', 'wait_agent', 'team_task_create', 'team_task_update',
    'team_task_get', 'team_task_list', 'workflow', 'subagent', 'subagent_fork'
  ]),
  autoCompressMinChars: 4000,
  // Explicit, configurable prefix size for opt-in automatic mode. This is not
  // a fallback for agent fences: those must always provide their own keep size.
  autoCompressKeepLines: 30,
  // Fold the reply-summary fence into a "已压缩" chip (click opens detail popover).
  foldReplySummary: true,
  // ── KV-Cache Invalidation & Post-Cache Deep Distillation (v2.3) ──
  cacheTtlHours: 24,
  cacheTtlSeconds: 86400,
  postCacheDistillEnabled: true,
  distillStripThinking: true,
  distillStripToolCalls: true,
  // ── Multi-signal distillation triggers (v2.4) ──
  triggerTtlEnabled: true,
  triggerVolumeEnabled: true,
  triggerRoundsEnabled: true,
  triggerVolumeTokens: 64000,
  triggerRounds: 8,
  triggerCeilingTokens: 256000,
  triggerMinSurplusTokens: 4000,
  // ── Turbo Pipeline Mode (v2.5) ──
  // Temporarily OFF by default and hidden from Settings UI: current LLM API
  // protocols (OpenAI Chat Completions terminates with finish_reason="tool_calls"
  // and cannot emit trailing text after tool_calls; OpenAI Responses allows
  // post-call message in schema but models still stop immediately after
  // function_call) prevent true tool-call + trailing-summary parallelism.
  // Code & tests are preserved for re-enablement once protocols support it.
  turboMode: false,
  // When extended thinking (<think>) is active, keep summary-first ordering:
  // measured thinking steps gain nothing from call-first (dispatch lands ~99ms
  // later, the post-call tail grows by ~519ms) and lose summary compliance.
  turboKeepSummaryFirstWhenThinking: true,
  // Wait for the trailing summary to land before building the next LLM call.
  // true  = blocking/await: R_{t-1} is replaced at the same node as Standard, no
  //         extra prefix invalidation, +0.02% measured cost.
  // false = non-blocking/optimistic: the next request is sent while R_{t-1} is
  //         still raw, so the deferred replacement invalidates the prefix a second
  //         time (replay: cache hit -12.5pp, uncached +103%, cost +87%).
  turboAwaitSummaryBeforeNextSend: true
});

function liveField(field) {
  return field.volatile();
}

export const Config = z.object({
  // ── 组 1：全局基础设置 ──
  enabled: liveField(z.boolean().default(CONFIG_DEFAULTS.enabled))
    .description('[全局基础] 全局启用 DSH-OSWYN 上下文精炼与压缩契约 (Enable DSH-OSWYN across all presets)'),
  autoApply: liveField(z.boolean().default(CONFIG_DEFAULTS.autoApply))
    .description('[全局基础] 在智能体步骤边界自动检测并应用精炼结果 (Automatically scan and compact tool/reply summaries at agent step boundaries)'),
  verbose: liveField(z.boolean().default(CONFIG_DEFAULTS.verbose))
    .description('[全局基础] 输出每步精炼与提示的详细调试诊断日志 (Verbose logging of every distillation action)'),

  // ── 组 2：多轮压缩意愿动态感知 (Adaptive Nudge) ──
  adaptiveNudgeEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.adaptiveNudgeEnabled))
    .description('[多轮意愿] 启用多轮对话动态压缩意愿感知引擎：根据 3D 亏损检测与 5 重守卫自适应注入分级提示 (Enable multi-turn dynamic willingness-aware adaptive nudge engine)'),
  uncompressedStepThreshold: liveField(z.number().default(CONFIG_DEFAULTS.uncompressedStepThreshold))
    .description('[多轮意愿] 连续未压缩工具调用步数门槛（维度 1）：超过此步数判定模型陷入非压缩惯性并触发契约强化提示 (Consecutive uncompressed step threshold)'),
  accumulatedPayloadThreshold: liveField(z.number().default(CONFIG_DEFAULTS.accumulatedPayloadThreshold))
    .description('[多轮意愿] 累积未压缩输出字符门槛（维度 2）：未压缩内容膨胀达到此字符数触发预算警报 (Accumulated uncompressed tool output characters threshold)'),
  deepHorizonTurns: liveField(z.number().default(CONFIG_DEFAULTS.deepHorizonTurns))
    .description('[多轮意愿] 深度对话注意力稀释轮数门槛（维度 3）：超过此轮数激活长程注意力稀释防护 (Deep horizon turn threshold for attention dilution)'),
  coldStartSteps: liveField(z.number().default(CONFIG_DEFAULTS.coldStartSteps))
    .description('[多轮意愿] 冷启动静默轮数（守卫 2）：前 N 轮探索阶段保持绝对静默，保护初期环境与结构探索 (Cold-start silence turns during initial exploration)'),
  cooldownSteps: liveField(z.number().default(CONFIG_DEFAULTS.cooldownSteps))
    .description('[多轮意愿] 提示冷却间隔步数（守卫 4）：每次发出提示后强制静默的步数，防止打扰模型思考 (Cooldown steps between consecutive nudges)'),
  minChars: liveField(z.number().default(CONFIG_DEFAULTS.minChars))
    .description('[多轮意愿] 候选噪声输出字符下限：低于此长度的输出视为安全紧凑内容，不计入亏损累加 (Minimum character length for noisy candidate)'),

  // ── 组 3：单步工具压力感知提示 ──
  nudgeEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.nudgeEnabled))
    .description('[单步压力] 启用单步工具输出体积过大压力提示 (Enable single-step tool pressure awareness nudges)'),
  nudgeThresholdChars: liveField(z.number().default(CONFIG_DEFAULTS.nudgeThresholdChars))
    .description('[单步压力] 单步正常工具输出字符触发门槛 (Character threshold for triggering tool output pressure nudge)'),
  nudgeThresholdLines: liveField(z.number().default(CONFIG_DEFAULTS.nudgeThresholdLines))
    .description('[单步压力] 单步正常工具输出行数触发门槛 (Line count threshold for triggering tool output pressure nudge)'),
  nudgeErrorThresholdChars: liveField(z.number().default(CONFIG_DEFAULTS.nudgeErrorThresholdChars))
    .description('[单步压力] 敏感阈值：工具调用报错/异常时的字符触发门槛 (Error-sensitive char threshold)'),
  nudgeErrorThresholdLines: liveField(z.number().default(CONFIG_DEFAULTS.nudgeErrorThresholdLines))
    .description('[单步压力] 敏感阈值：工具调用报错/异常时的行数触发门槛 (Error-sensitive line threshold)'),

  // ── 组 4：分级自动兜底与工具保护 ──
  autoCompressTiered: liveField(z.boolean().default(CONFIG_DEFAULTS.autoCompressTiered))
    .description('[兜底保护] 分级自动兜底：除保护名单外的工具，超过字符门槛且模型未写围栏时自动截断 (Tiered fallback auto-compression)'),
  autoCompress: liveField(z.boolean().default(CONFIG_DEFAULTS.autoCompress))
    .description('[兜底保护] 全量强制自动压缩（默认关闭：读取源码等建议由 Agent 自主决策）(Force auto-compression for all non-protected outputs)'),
  autoCompressMinChars: liveField(z.number().default(CONFIG_DEFAULTS.autoCompressMinChars))
    .description('[兜底保护] 自动压缩触发门槛（字符数，仅当分级或强制自动压缩开启时生效）(Auto-compress minimum characters threshold)'),
  autoCompressKeepLines: liveField(z.number().default(CONFIG_DEFAULTS.autoCompressKeepLines))
    .description('[兜底保护] 自动压缩截断保留头部行数（独立配置，不会覆盖模型自定围栏行数）(Auto-compress keep leading lines)'),
  autoCompressPtcSubcalls: liveField(z.boolean().default(CONFIG_DEFAULTS.autoCompressPtcSubcalls))
    .description('[兜底保护] PTC 专用：将 run_code 的外层聚合结果按子调用拆解折叠 (PTC aggregate run_code subcall compressor)'),
  autoCompressPtcProtectedOverflowChars: liveField(z.number().default(CONFIG_DEFAULTS.autoCompressPtcProtectedOverflowChars))
    .description('[兜底保护] PTC 混合保护溢出门槛（字符数）：含受保护子调用且混有噪声子调用时，超过此长度允许安全前缀截断（0 为关闭，默认 16000）(Mixed-PTC protected overflow char threshold)'),
  autoDiscardFailed: liveField(z.boolean().default(CONFIG_DEFAULTS.autoDiscardFailed))
    .description('[兜底保护] 调用报错或退出码非 0 时在下一步自动整段丢弃，仅保留失败摘要 (Automatically discard failed tool executions)'),
  autoDiscardTools: liveField(z.array(z.string()).default([...CONFIG_DEFAULTS.autoDiscardTools]))
    .description('[兜底保护] 无论输出长度都自动丢弃的工具名单，支持通配符（默认含 validate_dsh_ui）(Always discarded tool names)'),
  autoCompressTieredProtectedTools: liveField(z.array(z.string()).default([...CONFIG_DEFAULTS.autoCompressTieredProtectedTools]))
    .description('[兜底保护] 重要不可压缩工具保护名单，永远不被自动截断（默认含 run_code/read/write/edit 等）(Protected tool names)'),

  // ── 组 5：界面展示与双轨交互 ──
  contextRatioDetail: liveField(z.boolean().default(CONFIG_DEFAULTS.contextRatioDetail))
    .description('[全局基础] 点击上下文旁的 OSWYN 占比时显示独立详情浮窗（本会话统计）'),
  perTurnStats: liveField(z.boolean().default(CONFIG_DEFAULTS.perTurnStats))
    .description('[全局基础] 在每轮消息下方显示本轮的 OSWYN 压缩统计'),
  deepTurnBadge: liveField(z.boolean().default(CONFIG_DEFAULTS.deepTurnBadge))
    .description('[界面双轨] 在已完成轮次深度蒸馏的对话轮次下方显示「已轮次蒸馏」标记条 (Show per-turn deep distillation badge in chat UI)'),
  contextRatioBadge: liveField(z.boolean().default(CONFIG_DEFAULTS.contextRatioBadge))
    .description('[全局基础] 在输入框下方上下文指示旁显示 OSWYN 压缩占比徽标，点击查看压缩次数与主动/被动统计 (Show an OSWYN compression-ratio chip beside the composer context meter)'),
  badgeEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.badgeEnabled))
    .description('[界面双轨] 在前端对话界面中显示行内精炼徽章与详情抽屉 (Show oswyn compacting badges and drawer in chat UI)'),
  replySummaryEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.replySummaryEnabled))
    .description('[界面双轨] 启用助手长回复双轨投影：用户看完整版，下轮模型看紧凑备忘 (Assistant reply dual-track projection)'),
  hideReplySummaryInUi: liveField(z.boolean().default(CONFIG_DEFAULTS.hideReplySummaryInUi))
    .description('[界面双轨] 在前端对话界面隐藏用于模型的回复总结块 (Hide reply summary block in chat UI)'),
  foldReplySummary: liveField(z.boolean().default(CONFIG_DEFAULTS.foldReplySummary))
    .description('[界面双轨] 把回复精炼备忘折叠为「已压缩」卡片小条，点击可查看 (Fold reply summary into a clickable chip)'),

  // ── 组 6：KV-Cache 失效与后缓存深层精炼 (Post-Cache Distill) ──
  cacheTtlHours: liveField(z.number().default(CONFIG_DEFAULTS.cacheTtlHours))
    .description('[KV缓存失效] 服务端 KV-Cache 空闲失效时间门槛（小时，默认 24 小时）(Server-side KV cache idle TTL hours)'),
  cacheTtlSeconds: liveField(z.number().default(CONFIG_DEFAULTS.cacheTtlSeconds))
    .description('[KV缓存失效] 服务端 KV-Cache 空闲失效时间门槛（秒，默认 86400 秒即 24 小时）(Server-side KV cache idle TTL seconds)'),
  postCacheDistillEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.postCacheDistillEnabled))
    .description('[后缓存精炼] 启用 KV-Cache 失效后深层精炼投影（剥离历史思考与工具调用）(Enable post-cache deep distillation)'),
  distillStripThinking: liveField(z.boolean().default(CONFIG_DEFAULTS.distillStripThinking))
    .description('[后缓存精炼] 精炼时剥离历史轮次 <think> 推理内容 (Strip thinking tags from historical turns)'),
  distillStripToolCalls: liveField(z.boolean().default(CONFIG_DEFAULTS.distillStripToolCalls))
    .description('[后缓存精炼] 精炼时剥离历史轮次工具调用与结果序列 (Strip tool calls/results from historical turns)'),

  // ── 组 7：多信号精炼触发器 (v2.4 Triggers) ──
  triggerTtlEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.triggerTtlEnabled))
    .description('[精炼触发] E1 时间信号：KV-Cache 空闲失效时触发精炼（v2.3 行为，保留）(TTL signal)'),
  triggerVolumeEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.triggerVolumeEnabled))
    .description('[精炼触发] E2 体积信号：未精炼可剥离量超过门槛即武装精炼（绝对 Token 数）(Volume signal)'),
  triggerRoundsEnabled: liveField(z.boolean().default(CONFIG_DEFAULTS.triggerRoundsEnabled))
    .description('[精炼触发] E3 轮次信号：连续未精炼轮数超过门槛即武装精炼 (Round-count signal)'),
  triggerVolumeTokens: liveField(z.number().default(CONFIG_DEFAULTS.triggerVolumeTokens))
    .description('[精炼触发] 体积门槛 V：可剥离 Token 数（默认 64000，滚动检查点实测最优区间 48K–64K）(Removable-token volume threshold)'),
  triggerRounds: liveField(z.number().default(CONFIG_DEFAULTS.triggerRounds))
    .description('[精炼触发] 轮次门槛 R：连续未精炼轮数（默认 8，滚动检查点实测最优区间 6–10）(Undistilled round threshold)'),
  triggerCeilingTokens: liveField(z.number().default(CONFIG_DEFAULTS.triggerCeilingTokens))
    .description('[精炼触发] 硬上限 V_hard：原始表层 Token 数超过此值立即强制精炼，无视防抖下限 (Hard surface ceiling)'),
  triggerMinSurplusTokens: liveField(z.number().default(CONFIG_DEFAULTS.triggerMinSurplusTokens))
    .description('[精炼触发] 防抖下限：可剥离量低于此值不触发，避免为微小收益重置前缀缓存（默认 4000）(Anti-thrash surplus floor)'),

  // ── 组 8：Turbo 流水线加速模式 (v2.5 Turbo Mode，因协议限制暂默认关闭并在设置页隐藏) ──
  turboMode: liveField(z.boolean().default(CONFIG_DEFAULTS.turboMode))
    .description('[Turbo 加速] 启用 Turbo 流水线模式（因当前 API 协议与模型解码限制，调用工具后无法继续流式输出后置总结，暂默认关闭并在设置界面隐藏，待协议支持后重新启用）(Enable v2.5 Turbo call-first pipelining; default off until protocol supports post-tool-call text)'),
  turboKeepSummaryFirstWhenThinking: liveField(z.boolean().default(CONFIG_DEFAULTS.turboKeepSummaryFirstWhenThinking))
    .description('[Turbo 加速] 思考模式保持先总结再调用：启用 <think> 推理链时回退为先输出总结。实测思考步重排不产生收益（派发晚 99ms、尾巴长 519ms），且 Turbo-Pure 在 24 个思考轮次中漏写 1 次总结 (Keep summary-first ordering when extended thinking is active)'),
  turboAwaitSummaryBeforeNextSend: liveField(z.boolean().default(CONFIG_DEFAULTS.turboAwaitSummaryBeforeNextSend))
    .description('[Turbo 加速] 阻塞等待后置总结落盘（默认开启）：总结完成并替换 R_{t-1} 后才构造下一次请求。关闭 = 非阻塞/乐观模式：R_{t-1} 多走一轮并在下下一步二次失效前缀，重放显示命中 −12.5pp、未缓存 +103%、费用 +87%，且比阻塞慢 3.6pp (Await trailing summary before next LLM send)')
});

function currentValue(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function' && VOLATILE_WRITE in value) {
    return value.get();
  }
  return value;
}

/**
 * Build a live "resolved" face over a (possibly volatile) config object.
 * Every property is a getter that reads the latest value, falling back to
 * CONFIG_DEFAULTS when unset. Never throws on a null/undefined config.
 * @param {object} [config]
 * @returns {Record<string, any>}
 */
export function liveConfig(config) {
  const face = {};
  for (const [key, fallback] of Object.entries(CONFIG_DEFAULTS)) {
    Object.defineProperty(face, key, {
      enumerable: true,
      get() {
        const value = currentValue(config?.[key]);
        return value === undefined || value === null ? fallback : value;
      }
    });
  }
  return face;
}
