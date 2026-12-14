import { jsonSchema, stepCountIs, streamText, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import { localModel, OMLX_MODEL } from '../src/model.ts';
import { execBash, execEdit, execRead, execWrite } from '../src/tools.ts';
import type { AgentRunResult, RunAgentOptions, StepMetric, ToolCallMetric } from '../src/type/agent.ts';

/**
 * 主函数：运行传统 4 工具对照组 Agent（直接注册 read/write/edit/bash 及可选外部工具），
 * 输出与 QuickJS 版一致的指标结构用于 A/B 对比。
 */
export async function runBaseAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, extraTools = [], streamConsumer } = options;
  const initialMessages: ModelMessage[] =
    options.messages !== undefined ? options.messages : [{ role: 'user', content: options.prompt }];

  // 初始化单次对照会话的耗时、轮次与工具调用统计状态
  const runStart = performance.now();
  const steps: StepMetric[] = [];
  const toolCalls: ToolCallMetric[] = [];
  const innerHelperCalls: Record<string, number> = {
    read: 0,
    write: 0,
    edit: 0,
    bash: 0,
  };

  let currentStep = 0;
  let stepStartMs = performance.now();
  let currentStepToolMs = 0;
  let toolErrors = 0;

  /** 包装单次工具执行，统一累计次数、耗时、失败数并兜底把异常转为文本返回给模型。 */
  async function record<T>(toolName: string, fn: () => Promise<T>): Promise<T | string> {
    innerHelperCalls[toolName] = (innerHelperCalls[toolName] ?? 0) + 1;
    const t0 = performance.now();

    try {
      const value = await fn();
      const durationMs = Math.round(performance.now() - t0);
      currentStepToolMs += durationMs;
      toolCalls.push({ step: currentStep, toolName, durationMs, ok: true });

      return value;
    } catch (error) {
      const durationMs = Math.round(performance.now() - t0);
      const message = error instanceof Error ? error.message : String(error);
      currentStepToolMs += durationMs;
      toolErrors++;
      toolCalls.push({ step: currentStep, toolName, durationMs, ok: false, error: message });

      return `Error: ${message}`;
    }
  }

  const tools = createBaseToolSet(cwd, extraTools, record);

  // 启动流式多轮推理循环，按轮次采集 LLM/工具耗时与 Token 明细，并按需在 onChunk 消费流事件
  let finalFinishReason: string;
  let finalText: string;
  try {
    let streamError: unknown;
    const result = streamText({
      model: localModel,
      instructions: buildBaseSystemPrompt(options),
      messages: initialMessages,
      tools,
      stopWhen: stepCountIs(maxSteps),
      onChunk: streamConsumer ? ({ chunk }) => streamConsumer.consume(chunk) : undefined,
      onError: ({ error }) => {
        streamError ??= error;
      },
      onStepStart: ({ stepNumber }) => {
        currentStep = stepNumber;
        stepStartMs = performance.now();
        currentStepToolMs = 0;
      },
      onStepEnd: (event) => {
        // 拆分本轮 LLM 推理耗时与工具耗时，并提取各类 Token 明细
        const wallMs = Math.round(performance.now() - stepStartMs);
        const toolExecMs = currentStepToolMs;
        const llmMs = Math.max(0, wallMs - toolExecMs);
        const inputTokens = event.usage.inputTokens ?? 0;
        const cacheReadTokens = event.usage.inputTokenDetails?.cacheReadTokens ?? 0;
        const outputTokens = event.usage.outputTokens ?? 0;
        const reasoningTokens = event.usage.outputTokenDetails?.reasoningTokens ?? 0;
        const textTokens = event.usage.outputTokenDetails?.textTokens ?? 0;
        const toolNames = event.toolCalls.map((tc) => tc.toolName);

        steps.push({
          stepNumber: event.stepNumber,
          wallMs,
          toolExecMs,
          llmMs,
          finishReason: event.finishReason,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          reasoningTokens,
          textTokens,
          toolCalls: event.toolCalls.length,
          toolNames,
        });

        if (verbose) {
          console.error(
            `[base step ${event.stepNumber + 1}] ${(wallMs / 1000).toFixed(2)}s (llm=${(llmMs / 1000).toFixed(2)}s tool=${(toolExecMs / 1000).toFixed(2)}s) | in=${inputTokens} (cache=${cacheReadTokens}) out=${outputTokens} | tools=[${toolNames.join(', ')}]`
          );
        }
      },
    });

    await result.consumeStream();
    try {
      [finalFinishReason, finalText] = await Promise.all([result.finishReason, result.text]);
      if (streamError !== undefined) throw streamError;
    } catch (error) {
      throw streamError ?? error;
    }
  } finally {
    await streamConsumer?.flush?.();
  }

  // 跨轮次汇总耗时与 Token 用量，组装与 QuickJS 版对齐的结果结构
  const wallTimeMs = Math.round(performance.now() - runStart);
  const toolTimeMs = steps.reduce((acc, s) => acc + s.toolExecMs, 0);
  const llmTimeMs = Math.max(0, wallTimeMs - toolTimeMs);
  const inputTokens = steps.reduce((acc, s) => acc + s.inputTokens, 0);
  const cacheReadTokens = steps.reduce((acc, s) => acc + s.cacheReadTokens, 0);
  const outputTokens = steps.reduce((acc, s) => acc + s.outputTokens, 0);
  const reasoningTokens = steps.reduce((acc, s) => acc + s.reasoningTokens, 0);
  const textTokens = steps.reduce((acc, s) => acc + s.textTokens, 0);

  return {
    model: OMLX_MODEL,
    cwd,
    wallTimeMs,
    llmTimeMs,
    toolTimeMs,
    stepCount: steps.length,
    totalToolCalls: toolCalls.length,
    innerHelperCalls,
    toolErrors,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    reasoningTokens,
    textTokens,
    totalTokens: inputTokens + outputTokens,
    finalFinishReason,
    finalText,
    steps,
    toolCalls,
  };
}

/** 构造对照组直接暴露给大模型的 4 个基础工具与可选外部工具集。 */
function createBaseToolSet(
  cwd: string,
  extraTools: NonNullable<RunAgentOptions['extraTools']>,
  record: <T>(toolName: string, fn: () => Promise<T>) => Promise<T | string>
): ToolSet {
  // 注册 4 个基础文件与 Shell 工具，每次调用均经 record 包装统一记账
  const tools: ToolSet = {
    read: tool({
      description: 'Read a text file in the workspace. Lines are 1-indexed.',
      inputSchema: z.object({
        path: z.string().min(1).describe('File path relative to workspace or absolute inside workspace'),
        offset: z.number().optional().describe('1-indexed starting line number'),
        limit: z.number().optional().describe('Maximum number of lines to read'),
      }),
      execute: (input) => record('read', () => execRead(cwd, input)),
    }),
    write: tool({
      description: 'Create or overwrite a file in the workspace (creates parent directories automatically).',
      inputSchema: z.object({
        path: z.string().min(1).describe('Target file path'),
        content: z.string().describe('Full file contents'),
      }),
      execute: (input) => record('write', () => execWrite(cwd, input)),
    }),
    edit: tool({
      description: 'Apply one or more exact, unique text replacements to a file.',
      inputSchema: z.object({
        path: z.string().min(1).describe('Target file path'),
        edits: z
          .array(
            z.object({
              oldText: z.string().min(1).describe('Exact text to replace (must match uniquely)'),
              newText: z.string().describe('Replacement text'),
            })
          )
          .min(1),
      }),
      execute: (input) => record('edit', () => execEdit(cwd, input)),
    }),
    bash: tool({
      description: 'Run a bash command in the workspace directory.',
      inputSchema: z.object({
        command: z.string().min(1).describe('Bash command to run'),
        timeout: z.number().positive().optional().describe('Timeout in seconds (default 30)'),
      }),
      execute: (input, { abortSignal }) =>
        record('bash', async () => {
          const res = await execBash(cwd, input, { signal: abortSignal, cleanEnv: true });
          return `Exit code: ${res.exitCode}\n\n${res.output}`;
        }),
    }),
  };

  // 将可选外部/领域工具按原始 JSON Schema 直接平铺注册给大模型
  for (const extra of extraTools) {
    tools[extra.name] = tool({
      description: extra.description,
      inputSchema: jsonSchema<Record<string, unknown>>(extra.inputSchema),
      execute: (input) =>
        record(extra.name, async () => {
          const res = await extra.execute(input);
          return typeof res === 'string' ? res : JSON.stringify(res ?? null);
        }),
    });
  }

  return tools;
}

/** 拼装 4 工具对照组的系统提示词：说明 read/write/edit/bash 及并发与验证约束。 */
function buildBaseSystemPrompt(options: RunAgentOptions): string {
  const { cwd, extraInstructions } = options;
  const sections = [
    'You are a coding assistant. Help users inspect files, run commands, and modify code.',
    '',
    '<tools>',
    '- read: Read file contents (1-indexed offset/limit; capped at 2000 lines / 50 KiB)',
    '- write: Create or overwrite a file',
    '- edit: Make precise file edits with exact unique text replacement (supports multiple disjoint edits in one call)',
    '- bash: Execute bash commands (ls, rg, find, tests, etc.; timeout in seconds)',
    '</tools>',
    '',
    '<rules>',
    '- Minimize LLM round-trips without sacrificing accuracy or verification.',
    '- Batch independent read/bash calls in parallel in the same turn whenever possible.',
    '- Always read files before editing them. Match edits[].oldText uniquely with concise surrounding context.',
    '- Check exitCode and actual test/build output before concluding. Never guess line numbers or results.',
    '- Once verified, give a concise final answer.',
    '</rules>',
  ];

  if (extraInstructions) sections.push('', extraInstructions);
  sections.push('', '<cwd>', cwd, '</cwd>');
  return sections.join('\n');
}
