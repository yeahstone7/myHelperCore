import type { ToolSet } from 'ai';
import type { AgentPromptInput } from '../../contract/context.ts';

/** ConversationContext 具体实现的构造配置。 */
export interface ConversationContextOptions {
  instructions: string;
  tools: ToolSet;
  input: AgentPromptInput;
}
