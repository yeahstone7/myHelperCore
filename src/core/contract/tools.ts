import type { JSONSchema7 } from 'ai';

/** 外部/领域工具的统一描述契约（供业务 API、MCP Server 或客户端协议工具接入）。 */
export interface DomainToolSpec {
  /** 全局唯一工具名，建议带命名空间前缀，如 "billing__list_invoices"。 */
  name: string;
  /** 可选分组/命名空间（如 MCP Server 名 "github" 或业务域 "billing"）。 */
  namespace?: string;
  description: string;
  inputSchema: JSONSchema7;
  execute: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

/** execRead 的入参契约。 */
export interface ReadInput {
  path: string;
  /** 1-indexed 起始行号（从第 1 行开始计数）。 */
  offset?: number;
  /** 最多读取的行数（仍受默认 2000 行 / 50 KiB 上限约束）。 */
  limit?: number;
}

/** execWrite 的入参契约。 */
export interface WriteInput {
  path: string;
  content: string;
}

/** 单处精确文本替换条目（oldText 必须在目标文件中唯一匹配）。 */
export interface TextEdit {
  oldText: string;
  newText: string;
}

/** execEdit 的入参契约，支持单次对同一文件提交多处非重叠替换。 */
export interface EditInput {
  path: string;
  edits: TextEdit[];
}

/** execBash 的入参契约。 */
export interface BashInput {
  command: string;
  /** 命令超时时间，单位为秒（默认 30 秒）。 */
  timeout?: number;
}

/** execBash 的执行结果契约。 */
export interface BashResult {
  /** 进程退出码；超时固定返回 124。 */
  exitCode: number;
  output: string;
  truncated: boolean;
  durationMs: number;
}
