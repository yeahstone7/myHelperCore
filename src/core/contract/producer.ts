import type { LanguageModelUsage } from 'ai';
import type { AgentRunResult } from './agent.ts';
import type { StreamConsumer } from './consumer.ts';
import type { AgentContext, ToolTraceExploreRun, ToolTracePair } from './context.ts';
import type { CompactionReason, CompactionStrategy, EventBus } from './event.ts';

/** 单次生产小循环的可选执行控制参数。 */
export interface ProduceOptions {
  /** 可选：外部急停取消信号（触发后秒断流式模型请求并强杀在途工具，优雅返回 aborted）。 */
  signal?: AbortSignal;
}

/**
 * 生产层核心契约：协同原材料层（AgentContext）、消费层（StreamConsumer）与事件源（EventBus），
 * 驱动完整多轮生产循环（AgentLoop），通过事件总线同步推进状态并产出标准会话指标结果。
 */
export interface AgentProducer {
  /** 执行完整的多轮生产循环，直至模型自然收敛、达到最大轮次上限或收到外部取消信号。 */
  produce(
    context: AgentContext,
    consumer: StreamConsumer,
    eventBus: EventBus,
    options?: ProduceOptions
  ): Promise<AgentRunResult>;
}

/** 自动上下文压缩阈值与开关配置契约。 */
export interface CompactionConfig {
  /** 是否在输入 Token 达到高水位时自动执行压缩，默认 true。 */
  enabled?: boolean;
  /** 模型上下文窗口总容量（Token 数），默认读取环境变量或 131072。 */
  contextWindow?: number;
  /** 预留给模型生成、摘要提示与安全裕量的 Token 数，默认 16384；当 inputTokens >= contextWindow - reserveTokens 时触发。 */
  reserveTokens?: number;
  /** 是否启用基于 `toolTrace` 负向/正向突变 Pair 的在线局部压缩，默认跟随 `enabled`（即开启自动压缩时为 true）。 */
  pairCompaction?: boolean;
  /** 是否启用基于连续 `explore(ok)` 的在线局部压缩，默认跟随 `enabled`。 */
  exploreCompaction?: boolean;
  /** 连续 `explore(ok)` 遇到 `build/fix/error` 切出时触发局部压缩的 Token 门槛，默认 32000。 */
  exploreTransitionTokens?: number;
  /** 连续 `explore(ok)` 未切出时触发硬上限局部压缩的 Token 门槛，默认 64000。 */
  exploreMaxTokens?: number;
  /** 全量压缩时独立保留的纯 Tip 经验块 Token 上限，默认 10000（超出时先蒸馏去重再兜底截断）。 */
  maxTipsTokens?: number;
  /** Explore 局部压缩产出的探索事实块 Token 上限，默认 10000（块内附带时间线步数索引，全量压缩时并入综合考量）。 */
  maxExploreTokens?: number;
  /** 全量压缩正文摘要（`context:summary`）的 Token 上限，默认 20000。 */
  maxSummaryTokens?: number;
}

/** 单次上下文压缩请求的入参选项。 */
export interface CompactOptions {
  /** 触发来源：达到阈值自动触发、用户手动触发、突变 Pair 局部压缩，或重度 Explore 局部压缩，默认 'manual'。 */
  reason?: CompactionReason;
  /** 可选：用户通过 `/compact <focus>` 指定的重点保留方向。 */
  focus?: string;
  /** 可选：当 `reason === 'pair'` 时指定要局部压缩的闭合突变 Pair 区间。 */
  pair?: ToolTracePair;
  /** 可选：当 `reason === 'explore'` 时指定要局部压缩的连续 `explore(ok)` 区间。 */
  exploreRun?: ToolTraceExploreRun;
  /** 可选：标识本次 Explore 局部压缩由 64K 溢出还是 32K 状态切出触发。 */
  exploreTrigger?: 'overflow' | 'transition';
  /** 触发前最近一步观测到的输入 Token 数（供事件审计记录）。 */
  beforeInputTokens?: number;
  /** 可选：触发本次自动压缩的推理轮次编号。 */
  step?: number;
  /** 可选：外部急停取消信号，触发时立刻中止在途压缩请求且不走降级重试。 */
  signal?: AbortSignal;
}

/** 单次上下文压缩的执行结果摘要。 */
export interface CompactionResult {
  /** 是否实际执行了压缩（无可折叠历史时为 false）。 */
  compacted: boolean;
  /** 实际采用的压缩策略（fork 或 standalone）；未压缩时为 undefined。 */
  strategy?: CompactionStrategy;
  /** 写入上下文的摘要块唯一标识。 */
  summaryId?: string;
  /** 压缩生成的结构化交接摘要正文。 */
  summary?: string;
  /** 可选：全量压缩时独立保留的 Tip 经验块唯一标识（如 `context:tips`）。 */
  tipsId?: string;
  /** 可选：全量压缩时独立抽取并保留的纯 Tip 经验正文。 */
  tips?: string;
  /** 本次被折叠移除的旧时间线 Snippet 数量。 */
  removedCount: number;
  /** 压缩触发前观测到的输入 Token 数。 */
  beforeInputTokens: number;
  /** 本次压缩 LLM 请求自身的 Token 统计（含缓存命中数）。 */
  usage?: LanguageModelUsage;
  /** 跳过压缩时的原因说明（如 'nothing_to_compact'）。 */
  skippedReason?: string;
}

/**
 * 独立上下文压缩生产器契约：
 * 读取当前上下文并产出结构化交接摘要，通过向 EventBus 发射 `context.compacted` 事件驱动原材料层折叠历史与重建前缀基线。
 */
export interface CompactionProducer {
  /** 对当前上下文执行一次压缩并在完成后发射 `context.compacted` 领域事件。 */
  compact(
    context: AgentContext,
    eventBus: EventBus,
    options?: CompactOptions
  ): Promise<CompactionResult>;
}
