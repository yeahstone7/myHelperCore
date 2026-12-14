import { streamText, type LanguageModel } from 'ai';
import type { StreamConsumer, ToolExecutionRecord } from '../consumer/type/consumer.ts';
import type { AgentContext, StepMaterial } from '../context/type/context.ts';
import type { AgentRunResult } from '../type/agent.ts';
import type {
  AgentProducer,
  AgentProducerOptions,
  ProducerRunState,
  SingleStepOutput,
} from './type/producer.ts';

/**
 * 基于 Vercel AI SDK 单步 streamText 的生产层实现：
 * 内置完整多轮 AgentLoop（领料 prepare -> 单步流式生产 -> 消费端落定工具结果 -> 回库 commit -> 指标汇总），
 * 严格面向 AgentContext 与 StreamConsumer 契约接口编程，不耦合任何具体上下文或消费者实现。
 */
export class AiSdkAgentProducer implements AgentProducer {
  private readonly model: LanguageModel;
  private readonly modelName: string;
  private readonly cwd: string;
  private readonly maxSteps: number;
  private readonly verbose: boolean;
  private readonly logPrefix: string;
  /** 每次生产启动时用于拷贝初始化的底层原语计数键模板。 */
  private readonly initialInnerHelperCalls: Record<string, number>;

  /** 初始化生产线配置，绑定底层语言模型、最大轮次与日志选项。 */
  constructor(options: AgentProducerOptions) {
    this.model = options.model;
    this.modelName = options.modelName;
    this.cwd = options.cwd;
    this.maxSteps = options.maxSteps ?? 40;
    this.verbose = options.verbose ?? false;
    this.logPrefix = options.logPrefix ?? 'step';
    this.initialInnerHelperCalls = options.initialInnerHelperCalls ?? {
      read: 0,
      write: 0,
      edit: 0,
      bash: 0,
      list_tools: 0,
      call_tool: 0,
    };
  }

  /**
   * 公开主入口：驱动完整多轮生产循环并在收敛或触顶后汇总产出 AgentRunResult。
   * 主流程：createState -> loop(context.prepare -> runSingleStep -> drainToolResults -> context.commit -> recordStep) -> buildResult。
   */
  async produce(context: AgentContext, consumer: StreamConsumer): Promise<AgentRunResult> {
    const state = this.createState();
    let finalFinishReason = 'other';
    let finalText = '';

    for (let step = 0; step < this.maxSteps; step++) {
      const stepStartMs = performance.now();

      // 1. 向原材料层领料，并驱动单步模型流式生产，全部事件实时推入消费层
      const material = await context.prepare(step);
      const output = await this.runSingleStep(material, consumer);

      // 2. 取回消费层在本步执行的工具记录并累加本步工具指标
      const records = (await consumer.drainToolResults?.()) ?? [];
      const toolExecMs = this.recordToolRecords(step, records, state);
      this.recordStep(step, stepStartMs, toolExecMs, output, state);

      // 3. 将本轮模型回复与工具结果回库更新至原材料层
      const toolResultParts = records.map((r) => r.resultPart);
      context.commit(output.responseMessages, toolResultParts);

      finalFinishReason = output.finishReason;
      finalText = output.text;

      // 4. 若本轮无任何工具调用尝试，说明模型已收敛，结束生产循环
      if (output.step.toolCalls.length === 0) break;
    }

    return this.buildResult(state, finalFinishReason, finalText);
  }

  /** 初始化单次生产的统计状态容器。 */
  private createState(): ProducerRunState {
    return {
      runStart: performance.now(),
      steps: [],
      toolCalls: [],
      innerHelperCalls: { ...this.initialInnerHelperCalls },
      toolErrors: 0,
    };
  }

  /** 调用单步 streamText（不传 stopWhen，默认单步），把全部流分片交由 consumer 消费并捕获首个真实错误。 */
  private async runSingleStep(
    material: StepMaterial,
    consumer: StreamConsumer
  ): Promise<SingleStepOutput> {
    let streamError: unknown;

    // 仅发起单步模型推理：所有模型输出分片统一交由 consumer 消费
    const result = streamText({
      model: this.model,
      instructions: material.instructions,
      messages: material.messages,
      tools: material.tools,
      onChunk: ({ chunk }) => consumer.consume(chunk),
      onError: ({ error }) => {
        streamError ??= error;
      },
    });

    // 主动驱动整条流消费完毕后再读取本步结果，避免 streamText 以泛化错误掩盖根因
    await result.consumeStream();
    try {
      const [finishReason, text, step, responseMessages] = await Promise.all([
        result.finishReason,
        result.text,
        result.finalStep,
        result.responseMessages,
      ]);
      if (streamError !== undefined) throw streamError;
      return { finishReason, text, step, responseMessages };
    } catch (error) {
      throw streamError ?? error;
    }
  }

  /** 将消费层交回的本步工具执行记录汇总到状态容器，返回本步累计工具耗时（毫秒）。 */
  private recordToolRecords(
    step: number,
    records: ToolExecutionRecord[],
    state: ProducerRunState
  ): number {
    let toolExecMs = 0;

    for (const rec of records) {
      toolExecMs += rec.durationMs;
      if (!rec.ok) state.toolErrors++;
      state.toolCalls.push({
        step,
        toolName: rec.toolName,
        durationMs: rec.durationMs,
        ok: rec.ok,
        ...(rec.error ? { error: rec.error } : {}),
        ...(rec.innerCalls ? { innerCalls: rec.innerCalls } : {}),
      });

      if (rec.innerCalls) {
        for (const [k, v] of Object.entries(rec.innerCalls)) {
          state.innerHelperCalls[k] = (state.innerHelperCalls[k] ?? 0) + v;
        }
      }
    }

    return toolExecMs;
  }

  /** 记录单轮耗时、Token 明细与工具调用尝试，并在开启 verbose 时打印进度。 */
  private recordStep(
    stepNumber: number,
    stepStartMs: number,
    toolExecMs: number,
    output: SingleStepOutput,
    state: ProducerRunState
  ): void {
    // 拆分本轮 LLM 推理耗时与工具执行耗时，并提取各维度 Token 统计
    const wallMs = Math.round(performance.now() - stepStartMs);
    const llmMs = Math.max(0, wallMs - toolExecMs);
    const { usage, toolCalls } = output.step;
    const inputTokens = usage.inputTokens ?? 0;
    const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? 0;
    const textTokens = usage.outputTokenDetails?.textTokens ?? 0;
    const toolNames = toolCalls.map((tc) => tc.toolName);

    state.steps.push({
      stepNumber,
      wallMs,
      toolExecMs,
      llmMs,
      finishReason: output.finishReason,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      reasoningTokens,
      textTokens,
      toolCalls: toolCalls.length,
      toolNames,
    });

    if (this.verbose) {
      console.error(
        `[${this.logPrefix} ${stepNumber + 1}] ${(wallMs / 1000).toFixed(2)}s (llm=${(llmMs / 1000).toFixed(2)}s tool=${(toolExecMs / 1000).toFixed(2)}s) | in=${inputTokens} (cache=${cacheReadTokens}) out=${outputTokens} | tools=[${toolNames.join(', ')}]`
      );
    }
  }

  /** 跨轮次汇总端到端耗时、工具耗时与全维度 Token 用量，生成最终 AgentRunResult。 */
  private buildResult(
    state: ProducerRunState,
    finalFinishReason: string,
    finalText: string
  ): AgentRunResult {
    // 跨轮次聚合耗时与各维度 Token 总计
    const wallTimeMs = Math.round(performance.now() - state.runStart);
    const toolTimeMs = state.steps.reduce((acc, s) => acc + s.toolExecMs, 0);
    const llmTimeMs = Math.max(0, wallTimeMs - toolTimeMs);
    const inputTokens = state.steps.reduce((acc, s) => acc + s.inputTokens, 0);
    const cacheReadTokens = state.steps.reduce((acc, s) => acc + s.cacheReadTokens, 0);
    const outputTokens = state.steps.reduce((acc, s) => acc + s.outputTokens, 0);
    const reasoningTokens = state.steps.reduce((acc, s) => acc + s.reasoningTokens, 0);
    const textTokens = state.steps.reduce((acc, s) => acc + s.textTokens, 0);

    return {
      model: this.modelName,
      cwd: this.cwd,
      wallTimeMs,
      llmTimeMs,
      toolTimeMs,
      stepCount: state.steps.length,
      totalToolCalls: state.toolCalls.length,
      innerHelperCalls: state.innerHelperCalls,
      toolErrors: state.toolErrors,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      reasoningTokens,
      textTokens,
      totalTokens: inputTokens + outputTokens,
      finalFinishReason,
      finalText,
      steps: state.steps,
      toolCalls: state.toolCalls,
    };
  }
}
