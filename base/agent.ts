import { jsonSchema, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import { localModel, OMLX_MODEL } from '../src/model.ts';
import { CompositeStreamConsumer, streamModelStep, ToolCallConsumer } from '../src/stream.ts';
import { execBash, execEdit, execRead, execWrite } from '../src/tools.ts';
import type { AgentRunResult, RunAgentOptions, StepMetric, ToolCallMetric } from '../src/type/agent.ts';
import type { StreamConsumer, ToolCallInvocation } from '../src/type/stream.ts';

/**
 * 主函数：运行传统 4 工具对照组 Agent（使用与 QuickJS 版一致的显式单步 AgentLoop + ToolCallConsumer），
 * 输出统一指标结构用于公平的 A/B 对比。
 */
export async function runBaseAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, extraTools = [], streamConsumer } = options;
  const messages: ModelMessage[] =
    options.messages !== undefined ? [...options.messages] : [{ role: 'user', content: options.prompt }];
  const extraMap = new Map(extraTools.map((t) => [t.name, t]));
  const tools = createBaseToolSchemas(extraTools);
  const instructions = buildBaseSystemPrompt(options);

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
  async function record(toolName: string, fn: () => Promise<string>): Promise<string> {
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

  // 组装并行工具调用消费者（保持对照组同轮多工具并发能力）与可选外部观察者
  const toolConsumer = new ToolCallConsumer({
    execute: (call) => executeBaseToolCall(call, cwd, extraMap, record),
    observer: streamConsumer,
    mode: 'parallel',
  });
  const consumer: StreamConsumer = streamConsumer
    ? new CompositeStreamConsumer([streamConsumer, toolConsumer])
    : toolConsumer;

  let finalFinishReason = 'other';
  let finalText = '';

  // 显式多轮 AgentLoop：每轮单步流式推理 -> 并行消费工具调用 -> 写回消息历史
  try {
    for (let step = 0; step < maxSteps; step++) {
      currentStep = step;
      stepStartMs = performance.now();
      currentStepToolMs = 0;

      const output = await streamModelStep({
        model: localModel,
        instructions,
        messages,
        tools,
        consumer,
      });

      const toolResults = await toolConsumer.drainResults();

      // 拆分本轮 LLM 推理耗时与工具耗时，并提取各类 Token 明细
      const wallMs = Math.round(performance.now() - stepStartMs);
      const toolExecMs = currentStepToolMs;
      const llmMs = Math.max(0, wallMs - toolExecMs);
      const inputTokens = output.step.usage.inputTokens ?? 0;
      const cacheReadTokens = output.step.usage.inputTokenDetails?.cacheReadTokens ?? 0;
      const outputTokens = output.step.usage.outputTokens ?? 0;
      const reasoningTokens = output.step.usage.outputTokenDetails?.reasoningTokens ?? 0;
      const textTokens = output.step.usage.outputTokenDetails?.textTokens ?? 0;
      const toolNames = output.step.toolCalls.map((tc) => tc.toolName);

      steps.push({
        stepNumber: step,
        wallMs,
        toolExecMs,
        llmMs,
        finishReason: output.finishReason,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        reasoningTokens,
        textTokens,
        toolCalls: output.step.toolCalls.length,
        toolNames,
      });

      if (verbose) {
        console.error(
          `[base step ${step + 1}] ${(wallMs / 1000).toFixed(2)}s (llm=${(llmMs / 1000).toFixed(2)}s tool=${(toolExecMs / 1000).toFixed(2)}s) | in=${inputTokens} (cache=${cacheReadTokens}) out=${outputTokens} | tools=[${toolNames.join(', ')}]`
        );
      }

      finalFinishReason = output.finishReason;
      finalText = output.text;
      if (output.step.toolCalls.length === 0) break;

      messages.push(...output.responseMessages);
      if (toolResults.length > 0) {
        messages.push({ role: 'tool', content: toolResults });
      }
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

/** 构造对照组暴露给大模型的 4 个基础工具与可选外部工具 Schema（不挂 execute，由 ToolCallConsumer 执行）。 */
function createBaseToolSchemas(extraTools: NonNullable<RunAgentOptions['extraTools']>): ToolSet {
  // 注册 4 个基础文件与 Shell 工具声明
  const tools: ToolSet = {
    read: tool({
      description: 'Read a text file in the workspace. Lines are 1-indexed.',
      inputSchema: readInputSchema,
    }),
    write: tool({
      description: 'Create or overwrite a file in the workspace (creates parent directories automatically).',
      inputSchema: writeInputSchema,
    }),
    edit: tool({
      description: 'Apply one or more exact, unique text replacements to a file.',
      inputSchema: editInputSchema,
    }),
    bash: tool({
      description: 'Run a bash command in the workspace directory.',
      inputSchema: bashInputSchema,
    }),
  };

  // 将可选外部/领域工具按原始 JSON Schema 平铺注册给大模型
  for (const extra of extraTools) {
    tools[extra.name] = tool({
      description: extra.description,
      inputSchema: jsonSchema<Record<string, unknown>>(extra.inputSchema),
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

/** 分发并执行对照组单次工具调用，所有调用均通过 record 统一计次、计时与异常兜底。 */
function executeBaseToolCall(
  call: ToolCallInvocation,
  cwd: string,
  extraMap: Map<string, NonNullable<RunAgentOptions['extraTools']>[number]>,
  record: (toolName: string, fn: () => Promise<string>) => Promise<string>
): Promise<string> {
  switch (call.toolName) {
    case 'read':
      return record('read', () => execRead(cwd, readInputSchema.parse(call.input)));
    case 'write':
      return record('write', () => execWrite(cwd, writeInputSchema.parse(call.input)));
    case 'edit':
      return record('edit', () => execEdit(cwd, editInputSchema.parse(call.input)));
    case 'bash':
      return record('bash', async () => {
        const res = await execBash(cwd, bashInputSchema.parse(call.input), { cleanEnv: true });
        return `Exit code: ${res.exitCode}\n\n${res.output}`;
      });
    default: {
      const extra = extraMap.get(call.toolName);
      if (!extra) return Promise.resolve(`Error: Unknown tool: ${call.toolName}`);
      return record(extra.name, async () => {
        const res = await extra.execute((call.input ?? {}) as Record<string, unknown>);
        return typeof res === 'string' ? res : JSON.stringify(res ?? null);
      });
    }
  }
}

// 对照组 4 个基础工具的入参校验 Schema（供模型声明与消费端解析复用）
const readInputSchema = z.object({
  path: z.string().min(1).describe('File path relative to workspace or absolute inside workspace'),
  offset: z.number().optional().describe('1-indexed starting line number'),
  limit: z.number().optional().describe('Maximum number of lines to read'),
});
const writeInputSchema = z.object({
  path: z.string().min(1).describe('Target file path'),
  content: z.string().describe('Full file contents'),
});
const editInputSchema = z.object({
  path: z.string().min(1).describe('Target file path'),
  edits: z
    .array(
      z.object({
        oldText: z.string().min(1).describe('Exact text to replace (must match uniquely)'),
        newText: z.string().describe('Replacement text'),
      })
    )
    .min(1),
});
const bashInputSchema = z.object({
  command: z.string().min(1).describe('Bash command to run'),
  timeout: z.number().positive().optional().describe('Timeout in seconds (default 30)'),
});
