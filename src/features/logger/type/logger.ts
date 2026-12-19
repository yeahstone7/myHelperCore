import type { AgentFeature } from '../../../core/contract/index.ts';

/** JSONL 事件日志特性的构造配置。 */
export interface JsonlLoggerOptions {
  /** 可选：显式指定完整日志文件路径（指定时忽略 logDir 与 cwd）。 */
  filePath?: string;
  /** 可选：日志存放目录（默认全局 `~/.myhelper/logs`，可通过 `MYHELPER_HOME` 覆盖）。 */
  logDir?: string;
  /** 保留向后兼容字段（默认日志现已统一写入全局目录）。 */
  cwd?: string;
}

/** 带实际落盘路径属性的 JSONL 日志特性实例。 */
export interface JsonlLoggerFeature extends AgentFeature {
  /** 本次会话事件流落盘的 JSONL 文件绝对路径。 */
  readonly filePath: string;
}
