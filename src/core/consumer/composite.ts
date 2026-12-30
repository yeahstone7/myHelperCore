import type { StreamChunk, StreamConsumer } from '../contract/consumer.ts';
import type { ToolTraceSnapshot } from '../contract/context.ts';

/**
 * 组合流式消费者：将生产层吐出的每条 StreamChunk 按注册顺序广播给多个消费者，
 * 并在单步结束与会话结束时依次协调 settleStep、flush 与 close。
 */
export class CompositeStreamConsumer implements StreamConsumer {
  private readonly consumers: readonly StreamConsumer[];

  /** 按传入顺序注册一组下游 StreamConsumer。 */
  constructor(consumers: readonly StreamConsumer[]) {
    this.consumers = consumers;
  }

  /** 在每轮推理开始前将全局轮次号与急停取消信号依次同步给所有已注册的消费者。 */
  async beginStep(step: number, signal?: AbortSignal): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.beginStep?.(step, signal);
    }
  }

  /** 将单条流式事件依次分发给所有已注册的消费者。 */
  async consume(chunk: StreamChunk): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.consume(chunk);
    }
  }

  /** 在单步流结束后依次等待各子消费者完成在途工具并收齐领域事件发射。 */
  async settleStep(step: number): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.settleStep?.(step);
    }
  }

  /** 将上下文层最新的独立 `toolTrace` 只读快照依次广播给所有已注册的消费者。 */
  async consumeToolTrace(toolTrace: ToolTraceSnapshot): Promise<void> {
    for (const consumer of this.consumers) {
      await consumer.consumeToolTrace?.(toolTrace);
    }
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
