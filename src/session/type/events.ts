import type { BaseAgentEvent } from '../../core/contract/event.ts';

/** 运行中收到新消息时的投递策略：忙完排队（默认）、步间转向插话、或急停重开。 */
export type MessageDeliveryMode = 'followUp' | 'steer' | 'interrupt';

/** 会话启动完成后的初始语义事件（记录模型、工作区与基础系统指令，供会话日志自包含落盘与恢复）。 */
export interface SessionStartedEvent extends BaseAgentEvent {
  type: 'session.started';
  payload: {
    model: string;
    cwd: string;
    /** 本会话的基础系统核心指令文本（对应 `instruction:base`）。 */
    instructions: string;
  };
}

/** 整场 Agent 会话关闭时的收尾语义事件。 */
export interface SessionEndedEvent extends BaseAgentEvent {
  type: 'session.ended';
  payload: {
    finishReason: string;
    totalTokens: number;
    stepCount: number;
    /** 整场会话累计完成的大循环执行次数。 */
    runCount?: number;
  };
}

// 通过 TypeScript 开放事件映射增强向 EventBus 挂载 session.* 强类型事件，Core 本身对此保持零依赖
declare module '../../core/contract/event.ts' {
  interface ExtensionEventMap {
    'session.started': SessionStartedEvent;
    'session.ended': SessionEndedEvent;
  }
}
