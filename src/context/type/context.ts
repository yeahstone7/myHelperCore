import type { ToolSet } from 'ai';

/** SnippetContext 具体实现的构造配置。 */
export interface SnippetContextOptions {
  /** 基础系统核心指令文本（自动初始化为 instruction 槽位的 InstructionSnippet）。 */
  instructions: string;
  /** 本会话暴露给模型的工具 Schema 声明（不挂 execute）。 */
  tools: ToolSet;
}
