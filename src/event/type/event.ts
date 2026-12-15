/** InMemoryEventBus 具体实现的构造配置。 */
export interface InMemoryEventBusOptions {
  /** 是否在每次 emit 前执行 Zod Schema 校验，默认 true。 */
  validate?: boolean;
  /** 是否记录发射过的领域事件历史以供 getHistory() 查询，默认 true。 */
  recordHistory?: boolean;
}
