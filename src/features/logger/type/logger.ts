import type { AgentFeature } from '../../../core/contract/index.ts';

/** JSONL 事件日志特性的构造配置。 */
export interface JsonlLoggerOptions {
  /** 可选：显式指定完整日志文件路径（指定时忽略 logDir 与 cwd）。 */
  filePath?: string;
  /** 可选：日志存放目录（默认 `<cwd>/.myhelper/logs`）。 */
  logDir?: string;
  /** 当前工作区根目录（未传 filePath/logDir 时用于推导默认日志目录）。 */
  cwd?: string;
}

/** 带实际落盘路径属性的 JSONL 日志特性实例。 */
export interface JsonlLoggerFeature extends AgentFeature {
  /** 本次会话事件流落盘的 JSONL 文件绝对路径。 */
  readonly filePath: string;
}
