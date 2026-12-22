import type { EventValidator } from '../../contract/event.ts';

/** InMemoryEventBus 具体实现的构造配置。 */
export interface InMemoryEventBusOptions {
  /** 是否在每次 emit 前执行 Schema 校验，默认 true。 */
  validate?: boolean;
  /** 是否记录发射过的领域事件历史以供 getHistory() 查询，默认 true。 */
  recordHistory?: boolean;
  /** 可选：预注册的外层扩展事件校验器映射（按事件 type 索引，如 `session.started`、`workflow.started`）。 */
  extraEventValidators?: Record<string, EventValidator>;
}
