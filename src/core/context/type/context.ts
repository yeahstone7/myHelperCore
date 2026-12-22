import type { ToolSet } from 'ai';
import type { DomainToolSpec } from '../../contract/tools.ts';

/** SnippetContext 具体实现的构造配置。 */
export interface SnippetContextOptions {
  /** 基础系统核心指令文本（自动初始化为 instruction 槽位的 InstructionSnippet）。 */
  instructions: string;
  /** 本运行时暴露给模型的工具 Schema 声明（不挂 execute）。 */
  tools: ToolSet;
}

/** 构造 Code-Mode 双视图上下文所需的窄配置（仅含提示词拼装相关字段，零会话耦合）。 */
export interface CodeModeContextOptions {
  cwd: string;
  /** 运行期动态接入的外部/领域工具列表。 */
  extraTools?: DomainToolSpec[];
  /** 为 true 时不在系统提示词展开外部工具 Schema，改由模型按需发现。 */
  deferDomainSchemas?: boolean;
  /** 可选：追加到系统提示词末尾的额外约束指令。 */
  extraInstructions?: string;
}
