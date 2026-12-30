import type { ModelMessage, ToolResultPart, ToolSet } from 'ai';
import type { RunJsReason } from './consumer.ts';
import type {
  CompactionReason,
  CompactionStrategy,
  EventSource,
  EventSourceTag,
  Unsubscribe,
} from './event.ts';

/** 会话启动时的输入消息形态：传单条文本 prompt，或直接传多轮 ModelMessage 数组（二选一）。 */
export type AgentPromptInput =
  | {
      prompt: string;
      messages?: never;
    }
  | {
      /** 完整对话消息数组（支持多轮历史与多模态内容），默认不允许包含 system 角色。 */
      messages: ModelMessage[];
      prompt?: never;
    };

/** Snippet 渲染槽位：instruction 拼入稳定系统指令前缀，timeline 按时间顺序渲染为 ModelMessage[]。 */
export type SnippetSlot = 'instruction' | 'timeline';

/** 所有上下文基本单元共享的公共字段。 */
export interface BaseSnippet {
  /** 单元唯一标识（同 id 再次聚合时原地覆盖，支持动态更新与按 id 卸载）。 */
  id: string;
  /** 决定该单元渲染到系统指令前缀还是对话消息时间线。 */
  slot: SnippetSlot;
  createdAt: number;
  source: EventSourceTag;
}

/** 系统核心指令单元（常驻 instruction 稳定前缀槽位）。 */
export interface InstructionSnippet extends BaseSnippet {
  kind: 'instruction';
  slot: 'instruction';
  content: string;
}

/** 用户或外部注入的消息单元（渲染到 timeline 对话时间线）。 */
export interface MessageSnippet extends BaseSnippet {
  kind: 'message';
  slot: 'timeline';
  messages: ModelMessage[];
}

/** 单轮完整交互原子单元：将本轮 assistant 回复与全部 tool 结果成对绑定，裁剪时不可拆散。 */
export interface TurnSnippet extends BaseSnippet {
  kind: 'turn';
  slot: 'timeline';
  /** 所属推理轮次编号（从 0 开始）。 */
  step: number;
  assistantMessages: ModelMessage[];
  toolResults: ToolResultPart[];
}

/** 通用语义文本块单元：承载任意扩展特性（规则、目录、记忆、摘要等）注入的结构化片段。 */
export interface BlockSnippet extends BaseSnippet {
  kind: 'block';
  /** 外层 XML 边界标签名（如 rules、memory、summary）。 */
  tag: string;
  /** 可选：渲染到开标签上的属性键值对（如 name、description）。 */
  attrs?: Record<string, string>;
  content: string;
}

/** 上下文层维护的全部基本单元联合类型。 */
export type ContextSnippet =
  | InstructionSnippet
  | MessageSnippet
  | TurnSnippet
  | BlockSnippet;

/** 单轮生产所需的全部上下文原材料，由原材料层将当前 Snippet[] 投影渲染得出。 */
export interface StepMaterial {
  /** 本轮发给模型的顶层系统指令（由所有 instruction 槽位 Snippet 拼接而成）。 */
  instructions: string;
  /** 本轮发给模型的对话历史快照（由所有 timeline 槽位 Snippet 按序展开而成）。 */
  messages: ModelMessage[];
  /** 本轮暴露给模型的工具 Schema 声明（仅声明描述与入参 Schema，不挂载 execute）。 */
  tools: ToolSet;
}

/**
 * 单次工具调用轨迹条目（`toolTrace` 独立数据结构）：
 * 剥离冗长工具输出正文，仅保留轮次、调用标识、模型自评 `reason` 与工具执行错误信号，
 * 供消费者（展示/分析/突变检测）与上下文层压缩归档直接消费。
 */
export interface ToolTraceEntry {
  /** 所属推理轮次编号（从 0 开始）。 */
  step: number;
  /** 对应的工具调用唯一标识（便于回溯原 TurnSnippet 中的 toolResult）。 */
  toolCallId: string;
  /** 工具名称（如 `run_js`）。 */
  toolName: string;
  /** 本次调用前模型对上一小轮状态的枚举评价（非 `run_js` 或旧日志回放时可缺省）。 */
  reason?: RunJsReason;
  /** 工具业务语义是否成功（false 表示非零退出、参数校验失败或执行抛错）。 */
  ok: boolean;
  /** 工具调用失败时的简要错误说明（成功时为 undefined）。 */
  error?: string;
  /** 工具执行耗时（毫秒）。 */
  durationMs: number;
  /** 记录产生时间戳（毫秒级 Unix 时间戳）。 */
  timestamp: number;
}

/** 单次上下文压缩前由上下文层归档保存的 `toolTrace` 快照。 */
export interface ToolTraceArchive {
  /** 本次压缩写入的摘要块 ID（如 `context:summary`）。 */
  summaryId: string;
  /** 触发本次压缩的原因（threshold 或 manual）。 */
  reason: CompactionReason;
  /** 本次压缩实际采用的策略（fork 或 standalone）。 */
  strategy: CompactionStrategy;
  /** 本次压缩折叠移除的旧 Snippet ID 列表。 */
  removedSnippetIds: readonly string[];
  /** 本次压缩完成时间戳（毫秒级 Unix 时间戳）。 */
  compactedAt: number;
  /** 压缩前归属被折叠轮次的完整 `toolTrace` 条目快照（按执行顺序排列）。 */
  entries: readonly ToolTraceEntry[];
}

/**
 * 一组闭合的“负向突变 → 正向突变”排错区间（Pair）：
 * - 负向突变点：正常态进入异常态（`ok=false` 或 `reason='fix'`），左边界 `startStep` 统一为该负向步本身（不误删前一步正常探索/构建工作）；
 * - 若由 `reason='fix'` 触发，会附带 `precedingStep` 供压缩器只读参考引入问题的上下文；
 * - 正向突变点：异常态恢复回正常态（`positiveStep`），右边界 `endStep` 为恢复步之前最后一个异常步（不含正向恢复步本身，`positiveStep` 仅作只读恢复参考）。
 */
export interface ToolTracePair {
  /** 待压缩移除区间的起始轮次编号（含，等于 `negativeStep`）。 */
  startStep: number;
  /** 待压缩移除区间的结束轮次编号（含，等于正向恢复前最后一个异常步）。 */
  endStep: number;
  /** 触发负向突变的轮次编号（报错当步或首个 fix 步）。 */
  negativeStep: number;
  /** 触发负向突变的原因类型：工具直接报错（error）或模型自评修复（fix）。 */
  negativeTrigger: 'error' | 'fix';
  /** 可选：由 `fix` 触发时记录紧邻其前的一轮正常步编号（不删除，仅供压缩器只读参考问题来源）。 */
  precedingStep?: number;
  /** 触发正向恢复使该 Pair 闭合的轮次编号（不删除，仅供压缩器只读参考最终修复与验证结果）。 */
  positiveStep: number;
  /** 归属 `[startStep, endStep]` 压缩区间内的工具调用轨迹条目。 */
  entries: readonly ToolTraceEntry[];
}

/** 当前活跃窗口尾部尚未闭合的负向排错区间（已进入 error/fix 但尚未恢复正常态，全量压缩时需保护原文不被误删）。 */
export interface ToolTraceOpenNegative {
  /** 负向排错区间的起始轮次编号（含）。 */
  startStep: number;
  /** 触发负向突变的原因类型：工具报错（error）或模型自评修复（fix）。 */
  negativeTrigger: 'error' | 'fix';
  /** 当前已观测到的最后一个异常轮次编号（含）。 */
  lastNegativeStep: number;
}

/**
 * 当前活跃窗口中连续纯成功 `explore` 探索区间（供在线 Explore 局部压缩按 32K/64K 规则触发）：
 * - 若后续遇到 `build` / `fix` / `error`，则记录 `nextStep` 与 `nextTrigger`（出口步保留原文并作只读参考）；
 * - 若仍位于活跃尾部未切出，则 `nextStep` 为 `undefined`（供 64K 硬上限规则触发）。
 */
export interface ToolTraceExploreRun {
  /** 连续纯成功 `explore` 区间的起始轮次编号（含）。 */
  startStep: number;
  /** 连续纯成功 `explore` 区间的结束轮次编号（含）。 */
  endStep: number;
  /** 可选：切出探索态的首个出口轮次编号（build / fix / error，不删除，仅供只读参考）。 */
  nextStep?: number;
  /** 可选：触发探索态切出的出口轮次状态类别。 */
  nextTrigger?: 'build' | 'fix' | 'error';
  /** 归属 `[startStep, endStep]` 区间内的工具调用轨迹条目。 */
  entries: readonly ToolTraceEntry[];
}

/**
 * 上下文层维护的独立 `toolTrace` 只读快照：
 * - `current`：当前活跃（尚未被压缩折叠）窗口的工具调用轨迹；
 * - `archives`：历次上下文压缩前保存的历史归档快照（压缩后仍完整可查）；
 * - `all`：跨压缩窗口按执行先后顺序展开的全量工具调用轨迹；
 * - `closedPairs`：当前活跃窗口中已闭合且尚未被压缩的负向/正向突变 Pair 列表；
 * - `openNegative`：可选，当前活跃窗口尾部尚未闭合的负向排错区间（供全量压缩保护排错现场）；
 * - `exploreRuns`：当前活跃窗口中全部连续纯成功 `explore` 区间（供 32K 拐点与 64K 上限局部压缩判定）。
 */
export interface ToolTraceSnapshot {
  readonly current: readonly ToolTraceEntry[];
  readonly archives: readonly ToolTraceArchive[];
  readonly all: readonly ToolTraceEntry[];
  readonly closedPairs: readonly ToolTracePair[];
  readonly openNegative?: ToolTraceOpenNegative;
  readonly exploreRuns: readonly ToolTraceExploreRun[];
}

/**
 * 原材料层核心契约：主动订阅事件源（attach），将领域事件聚合为 ContextSnippet[] 与独立 toolTrace，
 * 并在每轮推理前通过 prepare() 投影渲染出不可变的 StepMaterial。
 */
export interface AgentContext {
  /** 当前上下文层维护的独立 `toolTrace` 只读快照（等同于 `getToolTrace()`）。 */
  readonly toolTrace: ToolTraceSnapshot;
  /** 主动订阅事件源，开始监听领域事件并聚合维护内部 Snippet[]；返回取消订阅函数。 */
  attach(source: EventSource): Unsubscribe;
  /** 可选：通知上下文进入第 step 轮推理态（不执行全量投影渲染，供外层缓存装饰器避免重复渲染）。 */
  beginStep?(step: number): void;
  /** 可选：在不进入新一轮推理态的前提下，获取当前与热缓存前缀对齐的 StepMaterial 快照（供 Cache-Safe Fork 压缩复用前缀）。 */
  snapshotMaterial?(): Promise<StepMaterial> | StepMaterial;
  /** 为第 step 轮（从 0 开始）将当前 Snippet[] 投影渲染为本轮所需的系统指令、消息历史与工具声明。 */
  prepare(step: number): Promise<StepMaterial> | StepMaterial;
  /** 返回当前已聚合的全部 Snippet 浅拷贝快照，便于审计、调试或持久化。 */
  getSnippets(): readonly ContextSnippet[];
  /** 返回当前上下文层维护的独立 `toolTrace` 只读快照（含活跃窗口与历次压缩前归档快照）。 */
  getToolTrace(): ToolTraceSnapshot;
}
