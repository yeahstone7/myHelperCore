import { pruneMessages, streamText, type LanguageModel, type ModelMessage } from 'ai';
import type {
  AgentContext,
  AgentProducer,
  AgentRunResult,
  EventBus,
  ModelProviderOptions,
  ProduceOptions,
  StepMaterial,
  StreamConsumer,
  ToolExecutionRecord,
} from '../contract/index.ts';
import type { AgentProducerOptions, ProducerRunState, SingleStepOutput } from './type/producer.ts';

/**
 * 基于 Vercel AI SDK 单步 streamText 的事件驱动生产层实现：
 * 协同 AgentContext、StreamConsumer 与 EventBus 驱动多轮 AgentLoop，
 * 支持全链路 AbortSignal 急停、步间 steer 插话续步以及单步异常/中止时的原子回滚收口。
 */
export class AiSdkAgentProducer implements AgentProducer {
  private readonly model: LanguageModel;
  private readonly modelName: string;
  private readonly cwd: string;
  private readonly maxSteps: number;
  private readonly maxOutputTokens?: number;
  private readonly providerOptions?: ModelProviderOptions;
  private readonly preserveReasoning: boolean;
  private readonly verbose: boolean;
  private readonly logPrefix: string;
  /** 每次生产启动时用于拷贝初始化的底层原语计数键模板。 */
  private readonly initialInnerHelperCalls: Record<string, number>;
  /** 跨多次大循环单调递增的全局推理轮次编号（确保 TurnSnippet.id 与消费端轮次严格唯一且一致）。 */
  private nextStep = 0;
  /** 本生产器实例累计启动的大循环运行次数（从 0 开始）。 */
  private nextRunIndex = 0;

  /** 初始化生产线配置，绑定底层语言模型、最大轮次与日志选项。 */
  constructor(options: AgentProducerOptions) {
    this.model = options.model;
    this.modelName = options.modelName;
    this.cwd = options.cwd;
    this.maxSteps = options.maxSteps ?? 40;
    this.maxOutputTokens = options.maxOutputTokens;
    this.providerOptions = options.providerOptions;
    this.preserveReasoning = options.preserveReasoning !== false;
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
    this.nextStep = options.initialStep ?? 0;
    this.nextRunIndex = options.initialRunIndex ?? 0;
  }

  /**
   * 公开主入口：驱动单次大循环内的多轮事件化生产小循环（ReAct Loop），收敛、急停或异常时统一发射 run.completed。
   * 主流程：subscribe(tool.completed & steer) -> loop(beginStep -> prepare -> runSingleStep -> settleStep -> emit step.completed) -> emit(run.completed)。
   */
  async produce(
    context: AgentContext,
    consumer: StreamConsumer,
    eventBus: EventBus,
    options?: ProduceOptions
  ): Promise<AgentRunResult> {
    const signal = options?.signal;
    const runIndex = this.nextRunIndex++;
    const state = this.createState();
    const stepToolMsMap = new Map<number, number>();
    let finalFinishReason = 'other';
    let finalText = '';
    let steeredThisStep = false;
    let activeStep: number | null = null;

    // 主动订阅 tool.completed 累计指标，并监听步内 user.message 以便接住末步 steer 插话
    const unsubscribeTools = eventBus.on('tool.completed', (event) => {
      const addedMs = this.recordToolRecord(event.step, event.payload.record, state);
      stepToolMsMap.set(event.step, (stepToolMsMap.get(event.step) ?? 0) + addedMs);
    });
    const unsubscribeSteer = eventBus.on('user.message', () => {
      steeredThisStep = true;
    });

    try {
      for (let round = 0; round < this.maxSteps; round++) {
        if (signal?.aborted) {
          finalFinishReason = 'aborted';
          break;
        }

        const step = this.nextStep++;
        const stepStartMs = performance.now();
        steeredThisStep = false;
        activeStep = step;

        // 1. 同步全局轮次号与急停信号、向原材料层领料并驱动单步流式模型推理
        await consumer.beginStep?.(step, signal);
        const material = await context.prepare(step);
        const output = await this.runSingleStep(material, consumer, signal);

        if (signal?.aborted) {
          await settleStepSafely(consumer, step);
          finalFinishReason = 'aborted';
          break;
        }

        // 2. 等待消费层并行工具全部落定并发完 tool.completed，随后发射本步完成事件驱动 Context 封箱
        await consumer.settleStep?.(step);
        if (signal?.aborted) {
          finalFinishReason = 'aborted';
          break;
        }

        const toolCallNames = output.step.toolCalls.map((tc) => tc.toolName);
        await eventBus.emit({
          type: 'model.step.completed',
          source: 'producer',
          step,
          timestamp: Date.now(),
          payload: {
            responseMessages: output.responseMessages,
            finishReason: output.finishReason,
            text: output.text,
            usage: output.step.usage,
            toolCallNames,
          },
        });
        activeStep = null;

        // 将上下文层封箱后的最新独立 toolTrace 快照推送给消费层
        await consumer.consumeToolTrace?.(context.getToolTrace());

        // 3. 记录本步指标；仅当未发起工具调用且本步未收到步间 steer 插话时自然收敛退出
        const toolExecMs = stepToolMsMap.get(step) ?? 0;
        this.recordStep(step, stepStartMs, toolExecMs, output, state);
        finalFinishReason = output.finishReason;
        finalText = output.text;

        if (signal?.aborted) {
          finalFinishReason = 'aborted';
          break;
        }
        if (output.step.toolCalls.length === 0 && !steeredThisStep) break;
      }

      const result = this.buildResult(state, finalFinishReason, finalText);
      await emitRunCompleted(eventBus, runIndex, result);
      return result;
    } catch (error) {
      if (activeStep !== null) {
        await settleStepSafely(consumer, activeStep);
      }

      // 急停信号触发的取消优雅收敛返回 aborted，不向调用方抛出未捕获异常
      if (signal?.aborted || isAbortError(error)) {
        const aborted = this.buildResult(state, 'aborted', finalText);
        await emitRunCompleted(eventBus, runIndex, aborted);
        return aborted;
      }

      // 真正异常时仍必发 run.completed(error)，触发 Context 回滚 inFlightStep 与特性收口后再重抛根因
      const failed = this.buildResult(state, 'error', finalText);
      try {
        await emitRunCompleted(eventBus, runIndex, failed);
      } catch {
        // 避免收口事件次生异常掩盖原始推理错误
      }
      throw error;
    } finally {
      unsubscribeSteer();
      unsubscribeTools();
    }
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

  /** 调用单步 streamText（支持 abortSignal 急停），把全部流分片交由 consumer 消费并捕获首个真实错误。 */
  private async runSingleStep(
    material: StepMaterial,
    consumer: StreamConsumer,
    signal?: AbortSignal
  ): Promise<SingleStepOutput> {
    let streamError: unknown;

    const messages = this.preserveReasoning
      ? material.messages
      : stripReasoningPartsFromMessages(material.messages);

    // 仅发起单步模型推理：所有模型输出分片统一交由 consumer 消费，透传 abortSignal 支持秒断流
    const result = streamText({
      model: this.model,
      instructions: material.instructions,
      messages,
      tools: material.tools,
      ...(this.maxOutputTokens ? { maxOutputTokens: this.maxOutputTokens } : {}),
      ...(this.providerOptions ? { providerOptions: this.providerOptions } : {}),
      ...(signal ? { abortSignal: signal } : {}),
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

  /** 累加单次工具执行记录到生产状态容器，返回该次调用耗时（毫秒）。 */
  private recordToolRecord(
    step: number,
    rec: ToolExecutionRecord,
    state: ProducerRunState
  ): number {
    if (!rec.ok) state.toolErrors++;
    state.toolCalls.push({
      step,
      toolName: rec.toolName,
      durationMs: rec.durationMs,
      ok: rec.ok,
      ...(rec.error ? { error: rec.error } : {}),
      ...(rec.innerCalls ? { innerCalls: rec.innerCalls } : {}),
      ...(rec.reason ? { reason: rec.reason } : {}),
    });

    if (rec.innerCalls) {
      for (const [k, v] of Object.entries(rec.innerCalls)) {
        state.innerHelperCalls[k] = (state.innerHelperCalls[k] ?? 0) + v;
      }
    }

    return rec.durationMs;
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

/** 发射标准 `run.completed` 领域事件，驱动上下文回滚与外层特性统一收尾。 */
function emitRunCompleted(
  eventBus: EventBus,
  runIndex: number,
  result: AgentRunResult
): Promise<void> {
  return eventBus.emit({
    type: 'run.completed',
    source: 'producer',
    timestamp: Date.now(),
    payload: {
      runIndex,
      finishReason: result.finalFinishReason,
      totalTokens: result.totalTokens,
      stepCount: result.stepCount,
    },
  });
}

/** 安全排空在途消费端工具（吞掉二次异常），避免残余并发任务在异常退出后泄漏事件。 */
async function settleStepSafely(consumer: StreamConsumer, step: number): Promise<void> {
  try {
    await consumer.settleStep?.(step);
  } catch {
    // 急停或异常路径忽略次生错误，保持主错误/取消语义纯净
  }
}

/** 判断异常是否属于标准 AbortError 取消异常。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** 使用 Vercel AI SDK 官方 `pruneMessages` 剥离历史 assistant 的思考分片（不修改原始上下文）。 */
export function stripReasoningPartsFromMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return pruneMessages({
    messages: [...messages],
    reasoning: 'all',
    emptyMessages: 'keep',
  });
}
