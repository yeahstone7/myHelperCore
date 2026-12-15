import type {
  AgentEvent,
  EventBus,
  EventListener,
  Unsubscribe,
} from '../contract/event.ts';
import { validateAgentEvent } from './schema.ts';
import type { InMemoryEventBusOptions } from './type/event.ts';

/**
 * 内存态强类型事件总线（实现 EventBus = EventSource + EventEmitter）：
 * 在 emit 时执行 Zod Schema 校验，并按订阅注册顺序逐一 await 分发，确保每轮状态聚合具备同步屏障。
 */
export class InMemoryEventBus implements EventBus {
  private readonly validate: boolean;
  private readonly recordHistory: boolean;
  private readonly listeners = new Set<EventListener>();
  private readonly history: AgentEvent[] = [];

  /** 初始化事件总线，默认开启 Schema 校验与事件历史记录。 */
  constructor(options: InMemoryEventBusOptions = {}) {
    this.validate = options.validate ?? true;
    this.recordHistory = options.recordHistory ?? true;
  }

  /** 订阅全部领域事件，返回幂等取消订阅函数。 */
  subscribe(listener: EventListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 按事件类型窄化订阅特定领域事件，返回取消订阅函数。 */
  on<T extends AgentEvent['type']>(
    type: T,
    listener: EventListener<Extract<AgentEvent, { type: T }>>
  ): Unsubscribe {
    const wrapped: EventListener = (event) => {
      if (event.type !== type) return;
      return listener(event as Extract<AgentEvent, { type: T }>);
    };
    return this.subscribe(wrapped);
  }

  /** 校验并顺序分发领域事件，依次 await 所有监听器完成后才返回，保障跨层同步屏障。 */
  async emit(event: AgentEvent): Promise<void> {
    const checked = this.validate ? validateAgentEvent(event) : event;
    if (this.recordHistory) {
      this.history.push(checked);
    }

    // 拷贝当前监听器快照后再遍历，避免监听器内部增删订阅影响本次派发
    for (const listener of [...this.listeners]) {
      await listener(checked);
    }
  }

  /** 返回已发射领域事件的浅拷贝历史快照。 */
  getHistory(): readonly AgentEvent[] {
    return [...this.history];
  }
}
