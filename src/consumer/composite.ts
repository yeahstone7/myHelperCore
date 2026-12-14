import type { StreamChunk, StreamConsumer, ToolExecutionRecord } from '../contract/consumer.ts';

/**
 * 组合流式消费者：将生产层吐出的每条 StreamChunk 按注册顺序广播给多个消费者，
 * 并在单步结束时聚合所有执行型消费者产出的工具结果记录。
 */
export class CompositeStreamConsumer implements StreamConsumer {
  private readonly consumers: readonly StreamConsumer[];

  /** 按传入顺序注册一组下游 StreamConsumer。 */
  constructor(consumers: readonly StreamConsumer[]) {
    this.consumers = consumers;
  }

  /** 将单条流式事件依次分发给所有已注册的消费者。 */
  async consume(chunk: StreamChunk): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.consume(chunk);
    }
  }

  /** 依次收集并合并所有支持工具执行的子消费者在本步产出的结果记录。 */
  async drainToolResults(): Promise<ToolExecutionRecord[]> {
    const records: ToolExecutionRecord[] = [];
    for (const consumer of this.consumers) {
      if (!consumer.drainToolResults) continue;
      const batch = await consumer.drainToolResults();
      records.push(...batch);
    }
    return records;
  }

  /** 依次冲刷所有已注册的消费者。 */
  async flush(): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.flush?.();
    }
  }

  /** 依次关闭所有已注册的消费者并释放其持有的外部资源。 */
  async close(): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.close?.();
    }
  }
}
