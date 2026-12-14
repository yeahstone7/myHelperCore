import type { ModelMessage, ToolResultPart, ToolSet } from 'ai';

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

/** 单轮生产所需的全部上下文原材料，由原材料层按轮次组装提供。 */
export interface StepMaterial {
  instructions: string;
  messages: ModelMessage[];
  tools: ToolSet;
}

/** ConversationContext 的构造配置。 */
export interface ConversationContextOptions {
  instructions: string;
  tools: ToolSet;
  input: AgentPromptInput;
}

/**
 * 原材料层契约：唯一持有并维护对话历史 messages，对外只暴露“领料（prepare）”与“回库（commit）”两个动作。
 * 后续上下文压缩、记忆召回、动态工具切换均在本契约实现内演进，与生产层和消费层完全解耦。
 */
export interface AgentContext {
  /** 为第 step 轮（从 0 开始）准备本轮所需的系统指令、消息历史快照与工具声明。 */
  prepare(step: number): Promise<StepMaterial> | StepMaterial;
  /** 将本轮模型回复消息与消费层产出的工具结果回写进对话历史。 */
  commit(responseMessages: ModelMessage[], toolResults: ToolResultPart[]): void;
}
