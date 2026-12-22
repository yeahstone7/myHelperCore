import type {
  AgentEvent,
  AgentEventMap,
  CustomAgentEvent,
  EventBus,
  EventListener,
  EventValidator,
  Unsubscribe,
} from '../contract/event.ts';
import { validateAgentEvent } from './schema.ts';
import type { InMemoryEventBusOptions } from './type/event.ts';

/**
 * 内存态强类型开放事件总线（实现 EventBus = EventSource + EventEmitter + 扩展校验注册表）：
 * 内置校验 7 个核心原子事件，同时支持外层编排器与特性动态注册 `session.*` / `workflow.*` 等扩展事件校验器，
 * 在 emit 时按订阅注册顺序逐一 await 分发，确保跨层状态聚合具备同步屏障。
 */
export class InMemoryEventBus implements EventBus {
  private readonly validate: boolean;
  private readonly recordHistory: boolean;
  private readonly listeners = new Set<EventListener<AgentEvent>>();
  private readonly history: AgentEvent[] = [];
  private readonly customValidators = new Map<string, EventValidator>();

  /** 初始化事件总线，默认开启 Schema 校验与事件历史记录，并可预注册扩展事件校验器。 */
  constructor(options: InMemoryEventBusOptions = {}) {
    this.validate = options.validate ?? true;
    this.recordHistory = options.recordHistory ?? true;
    for (const [type, validator] of Object.entries(options.extraEventValidators ?? {})) {
      this.customValidators.set(type, validator);
    }
  }

  /** 注册外层自定义扩展事件的运行时校验器（同 type 幂等覆盖）。 */
  registerEventValidator(type: string, validator: EventValidator): void {
    this.customValidators.set(type, validator);
  }

  /** 订阅全部领域事件，返回幂等取消订阅函数。 */
  subscribe(listener: EventListener<AgentEvent>): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 按已知强类型事件名窄化订阅领域事件，返回取消订阅函数。 */
  on<T extends keyof AgentEventMap>(
    type: T,
    listener: EventListener<AgentEventMap[T]>
  ): Unsubscribe;
  /** 按自定义事件名订阅外层扩展领域事件，返回取消订阅函数。 */
  on<E extends CustomAgentEvent = CustomAgentEvent>(
    type: string,
    listener: EventListener<E>
  ): Unsubscribe;
  on(type: string, listener: EventListener<any>): Unsubscribe {
    const wrapped: EventListener<AgentEvent> = (event) => {
      if (event.type !== type) return;
      return listener(event);
    };
    return this.subscribe(wrapped);
  }

  /** 校验并顺序分发领域事件，依次 await 所有监听器完成后才返回，保障跨层同步屏障。 */
  async emit(event: AgentEvent | CustomAgentEvent): Promise<void> {
    const checked = (
      this.validate ? validateAgentEvent(event, this.customValidators) : event
    ) as AgentEvent;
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
