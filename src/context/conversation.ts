import type { ModelMessage, ToolResultPart, ToolSet } from 'ai';
import type { AgentContext, AgentPromptInput, StepMaterial } from '../contract/context.ts';
import type { ConversationContextOptions } from './type/context.ts';

/**
 * 通用对话原材料实现：持有私有 messages 历史，提供标准的领料（prepare）与回库（commit）能力，
 * 供 QuickJS 模式与 4 工具对照组共同复用。
 */
export class ConversationContext implements AgentContext {
  private readonly instructions: string;
  private readonly tools: ToolSet;
  /** 私有对话历史数组：始终浅拷贝初始化，确保不原地篡改调用方传入的数组。 */
  private readonly messages: ModelMessage[];

  /** 初始化对话原材料，归一化初始 prompt / messages 并锁定本会话指令与工具 Schema。 */
  constructor(options: ConversationContextOptions) {
    this.instructions = options.instructions;
    this.tools = options.tools;
    this.messages = normalizeInitialMessages(options.input);
  }

  /** 为当前轮次提供系统指令、消息快照与工具声明。 */
  prepare(_step: number): StepMaterial {
    return {
      instructions: this.instructions,
      messages: [...this.messages],
      tools: this.tools,
    };
  }

  /** 将本轮模型回复与工具结果依次回写进私有消息历史。 */
  commit(responseMessages: ModelMessage[], toolResults: ToolResultPart[]): void {
    this.messages.push(...responseMessages);
    if (toolResults.length > 0) {
      this.messages.push({ role: 'tool', content: toolResults });
    }
  }

  /** 返回当前完整对话历史的浅拷贝快照，便于外部审计、持久化或续聊。 */
  getMessages(): ModelMessage[] {
    return [...this.messages];
  }
}

/** 将二选一的 prompt 或 messages 归一化为独立的 ModelMessage 数组副本。 */
function normalizeInitialMessages(input: AgentPromptInput): ModelMessage[] {
  if (input.messages !== undefined) {
    return [...input.messages];
  }
  return [{ role: 'user', content: input.prompt }];
}
