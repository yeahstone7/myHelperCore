import type { AgentEvent, AgentFeature } from '../../../core/contract/index.ts';

/** 磁盘持久化会话日志的轻量摘要（供 `--list-sessions` 与 `/resume` 列表展示）。 */
export interface SessionLogSummary {
  /** 会话短 ID（默认取文件名不含 `.jsonl` 后缀）。 */
  readonly id: string;
  /** 磁盘 `.jsonl` 日志文件的绝对路径。 */
  readonly filePath: string;
  /** 会话记录的工作区目录（无 `session.started` 时为空字符串）。 */
  readonly cwd: string;
  /** 会话最后使用的模型名称。 */
  readonly model: string;
  /** 会话创建时间戳（毫秒）。 */
  readonly startedAt: number;
  /** 会话最后更新时间戳（毫秒）。 */
  readonly updatedAt: number;
  /** 用户提问轮次总数。 */
  readonly turns: number;
  /** 模型推理总步数。 */
  readonly steps: number;
  /** 累计消耗 Token 数。 */
  readonly totalTokens: number;
  /** 首条用户提问的精简预览文本。 */
  readonly firstUserMessage: string;
  /** 最近一次大循环结束原因（如 `stop` / `aborted` / `interrupted`）。 */
  readonly lastFinishReason: string;
  /** 解析时因崩溃截断而跳过的损坏行数。 */
  readonly corruptedLines: number;
}

/** JSONL 事件日志特性的构造配置。 */
export interface JsonlLoggerOptions {
  /** 可选：显式指定完整日志文件路径（指定时忽略 logDir 与 cwd；恢复续写原会话时传入）。 */
  filePath?: string;
  /** 可选：日志存放目录（默认全局 `~/.myhelper/logs`，可通过 `MYHELPER_HOME` 覆盖）。 */
  logDir?: string;
  /** 保留向后兼容字段（默认日志现已统一写入全局目录）。 */
  cwd?: string;
  /** 可选：会话启动前通过 `AgentFeature.getInitialEvents()` 注入的历史事件流（用于无副作用恢复）。 */
  initialEvents?: readonly AgentEvent[];
}

/** 带实际落盘路径属性的 JSONL 日志特性实例。 */
export interface JsonlLoggerFeature extends AgentFeature {
  /** 本次会话事件流落盘的 JSONL 文件绝对路径。 */
  readonly filePath: string;
}

/** 一步创建“从磁盘恢复并继续持久化”特性的配置选项。 */
export interface SessionResumeFeatureOptions {
  /** 恢复目标：`last` / 完整或短会话 ID / `.jsonl` 文件路径。 */
  target: string;
  /** 可选：自定义日志目录（默认 `~/.myhelper/logs`）。 */
  logDir?: string;
  /** 可选：当前工作区目录（`last` 优先匹配同工作区最新会话）。 */
  cwd?: string;
  /** 可选：为 true 时基于历史事件分叉出新 `.jsonl`，不修改原历史文件。 */
  fork?: boolean;
  /** 可选：解析 `last` 或短 ID 时排除指定日志文件（如 TUI 内排除当前正在打开的空会话）。 */
  excludeFilePath?: string;
}

/** 从磁盘加载完成、可直接挂载进 `createAgentSession({ features })` 的恢复持久化特性句柄。 */
export interface ResumedSessionFeature extends JsonlLoggerFeature {
  /** 从磁盘解析出的完整历史日志与摘要。 */
  readonly loaded: LoadedSessionLog;
  /** 是否采用了 `--fork` 分叉模式写入新文件。 */
  readonly forked: boolean;
  /** 原会话最后一次 `session.started` 记录的模型引用（便于外层在未覆盖模型时沿用）。 */
  readonly savedModel?: string;
  /** 原会话最后一次 `session.started` 记录的工作区路径。 */
  readonly savedCwd?: string;
}

/** 从单个 `.jsonl` 文件加载解析后的完整会话事件与摘要。 */
export interface LoadedSessionLog {
  /** 会话短 ID（文件名去除 `.jsonl` 后缀）。 */
  readonly id: string;
  /** 日志文件绝对路径。 */
  readonly filePath: string;
  /** 校验通过的有序领域事件流。 */
  readonly events: readonly AgentEvent[];
  /** 提取好的会话摘要元数据。 */
  readonly summary: SessionLogSummary;
  /** 解析时因崩溃截断而跳过的损坏行数。 */
  readonly corruptedLines: number;
}

/** 扫描磁盘历史会话清单时的筛选选项。 */
export interface ListSavedSessionsOptions {
  /** 可选：自定义日志目录（默认 `~/.myhelper/logs`）。 */
  logDir?: string;
  /** 可选：仅列出指定工作区目录的历史会话。 */
  cwd?: string;
  /** 可选：最多返回的会话条数。 */
  limit?: number;
  /** 可选：排除指定日志文件路径（例如 TUI 内执行 `/resume` 时排除当前刚建的空会话）。 */
  excludeFilePath?: string;
  /** 可选：是否包含尚未发生任何用户对话（turns=0）的空会话，默认 false。 */
  includeEmpty?: boolean;
}

/** 解析会话引用目标（`last` / 短 ID / 文件路径）时的上下文选项。 */
export interface ResolveSessionLogOptions {
  logDir?: string;
  /** 可选：传入当前工作区路径时，`last` 优先匹配同工作区最新会话。 */
  cwd?: string;
  /** 可选：解析 `last` 或短 ID 时排除指定日志文件路径（避免恢复到自身当前空会话）。 */
  excludeFilePath?: string;
}

/** 基于已有事件流分叉新 `.jsonl` 会话文件时的配置。 */
export interface ForkSessionLogOptions {
  logDir?: string;
}

/** 供 TUI 重绘历史对话流使用的精简回放条目。 */
export interface TranscriptReplayEntry {
  kind: 'user' | 'assistant' | 'compaction';
  text: string;
  timestamp: number;
}
