import { createAgentRuntime } from '../core/agent.ts';
import { AgentSessionRuntime } from './agent-session.ts';
import { registerSessionEventValidators } from './schema.ts';
import type { AgentSession, AgentSessionOptions } from './type/session.ts';

export { AgentSessionRuntime } from './agent-session.ts';
export {
  registerSessionEventValidators,
  sessionEndedEventSchema,
  sessionStartedEventSchema,
} from './schema.ts';
export type {
  MessageDeliveryMode,
  SessionEndedEvent,
  SessionStartedEvent,
} from './type/events.ts';
export type {
  AgentSession,
  AgentSessionOptions,
  AgentSessionRuntimeOptions,
  AgentSessionState,
  QueuedCompactTask,
  QueuedRunTask,
  QueuedSessionTask,
  RunWaiter,
  SendMessageOptions,
} from './type/session.ts';

/**
 * 创建交互式多轮 Code-Mode 会话（Session 编排层入口）：
 * 先由 Core 构建底层 `AgentRuntime`（含四层内核、压缩器、全部 Features 与初始事件水合），
 * 再注册会话扩展事件校验器、发射 `session.started` 并包一层 `AgentSessionRuntime` 状态机返回。
 * 主流程：createAgentRuntime -> registerSessionEventValidators -> emit(session.started) -> new AgentSessionRuntime。
 */
export async function createAgentSession(options: AgentSessionOptions): Promise<AgentSession> {
  const runtime = await createAgentRuntime(options);

  try {
    registerSessionEventValidators(runtime.bus);
    await runtime.bus.emit({
      type: 'session.started',
      source: 'system',
      timestamp: Date.now(),
      payload: {
        model: runtime.modelName,
        cwd: runtime.cwd,
        instructions: runtime.baseInstructions,
      },
    });
    return new AgentSessionRuntime({ runtime });
  } catch (error) {
    await runtime.close();
    throw error;
  }
}
