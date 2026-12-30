import { jsonSchema, tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { CompositeStreamConsumer } from '../src/core/consumer/composite.ts';
import { ToolCallConsumer } from '../src/core/consumer/tool-call.ts';
import { FrozenPrefixContext } from '../src/core/context/frozen-prefix-context.ts';
import { SnippetContext } from '../src/core/context/snippet-context.ts';
import type {
  AgentRunResult,
  EventEmitter,
  RunAgentOptions,
  StreamConsumer,
  ToolCallInvocation,
  ToolExecutionOutcome,
} from '../src/core/contract/index.ts';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { AiSdkAgentProducer } from '../src/core/producer/agent-loop.ts';
import { DefaultAgentRuntime } from '../src/core/runtime.ts';
import { attachFeatures, collectFeatureTools } from '../src/core/shared/feature-host.ts';
import { execBash, execEdit, execRead, execWrite } from '../src/core/shared/tools.ts';
import { resolveSessionModel } from '../src/models/index.ts';
import {
  AgentSessionRuntime,
  registerSessionEventValidators,
  type AgentSession,
  type AgentSessionOptions,
} from '../src/session/index.ts';

/**
 * 创建传统 4 工具对照组的长驻会话（复用同一 AgentSessionRuntime 与 AiSdkAgentProducer）。
 */
export async function createBaseSession(options: AgentSessionOptions): Promise<AgentSession> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer, features } = options;

  // 1. 解析标准模型、收集特性领域工具，组装 4 工具 + 领域工具 Schema 并绑定上下文订阅（对照组保持并发工具调用）
  const resolvedModel = await resolveSessionModel(options.model, {
    parallelToolCalls: true,
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.thinkingBudget !== undefined ? { thinkingBudget: options.thinkingBudget } : {}),
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.preserveReasoning !== undefined
      ? { preserveReasoning: options.preserveReasoning }
      : {}),
  });
  const modelExec = resolvedModel.toExecutionConfig();

  const eventBus = options.eventBus ?? new InMemoryEventBus();
  const extraTools = collectFeatureTools(options.extraTools, features, eventBus);
  const context = createBaseContext({ ...options, extraTools });
  const detachContext = context.attach(eventBus);

  // 2. 消费层与生产层：组装并行 ToolCallConsumer 与主线 AiSdkAgentProducer
  const consumer = createBaseConsumer(cwd, extraTools, eventBus, streamConsumer);
  const producer = new AiSdkAgentProducer({
    model: modelExec.languageModel,
    modelName: modelExec.modelName,
    cwd,
    maxSteps,
    preserveReasoning: modelExec.preserveReasoning,
    ...(modelExec.maxOutputTokens !== undefined ? { maxOutputTokens: modelExec.maxOutputTokens } : {}),
    ...(modelExec.providerOptions !== undefined ? { providerOptions: modelExec.providerOptions } : {}),
    verbose,
    logPrefix: 'base step',
    initialInnerHelperCalls: { read: 0, write: 0, edit: 0, bash: 0 },
  });

  // 3. 挂载扩展特性、构造 AgentRuntime 并发射 session.started 启动会话；异常时回滚资源
  let detachFeatures: (() => void) | undefined;
  try {
    detachFeatures = await attachFeatures(features, eventBus);
    registerSessionEventValidators(eventBus);
    const baseSnippet = context.getSnippets().find((s) => s.id === 'instruction:base');
    const baseInstructions = baseSnippet?.kind === 'instruction' ? baseSnippet.content : '';
    const cleanupFeatures = detachFeatures;
    const runtime = new DefaultAgentRuntime({
      bus: eventBus,
      context,
      consumer,
      producer,
      model: resolvedModel.toDescriptor(),
      modelName: modelExec.modelName,
      cwd,
      baseInstructions,
      onClose: () => {
        cleanupFeatures();
        detachContext();
      },
    });
    await eventBus.emit({
      type: 'session.started',
      source: 'system',
      timestamp: Date.now(),
      payload: {
        model: modelExec.modelName,
        cwd,
        instructions: baseInstructions,
      },
    });

    return new AgentSessionRuntime({ runtime });
  } catch (error) {
    detachFeatures?.();
    await consumer.close?.();
    detachContext();
    throw error;
  }
}

/**
 * 主函数：单次运行传统 4 工具对照组会话（创建会话 -> 发送初始输入 -> 自动关闭），用于公平 A/B 对比。
 * 主流程：createBaseSession -> session.send(options) -> finally session.close()。
 */
export async function runBaseAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const session = await createBaseSession(options);
  try {
    return await session.send(options);
  } finally {
    await session.close();
  }
}

/** 构造 4 工具对照组的双视图上下文（逻辑视图 + 冻结前缀缓存视图）。 */
function createBaseContext(options: AgentSessionOptions): FrozenPrefixContext {
  const logical = new SnippetContext({
    instructions: buildBaseSystemPrompt(options),
    tools: createBaseToolSchemas(options.extraTools ?? []),
  });
  return new FrozenPrefixContext(logical);
}

/** 拼装 4 工具对照组的系统提示词：说明 read/write/edit/bash 及并发与验证约束。 */
function buildBaseSystemPrompt(options: AgentSessionOptions): string {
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

/** 构造对照组暴露给大模型的 4 个基础工具与可选外部工具 Schema（不挂 execute，由消费层执行）。 */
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

/** 构造对照组的统一消费链路：启用并行工具消费模式并通过 EventEmitter 发射工具结果事件。 */
function createBaseConsumer(
  cwd: string,
  extraTools: NonNullable<RunAgentOptions['extraTools']>,
  emitter: EventEmitter,
  observer?: StreamConsumer
): StreamConsumer {
  const extraMap = new Map(extraTools.map((t) => [t.name, t]));
  const toolConsumer = new ToolCallConsumer({
    execute: (call) => executeBaseToolCall(call, cwd, extraMap),
    emitter,
    observer,
    mode: 'parallel',
  });

  if (!observer) return toolConsumer;
  return new CompositeStreamConsumer([observer, toolConsumer]);
}

/** 执行对照组单次工具调用，兜底捕获异常并按统一格式回传结果与调用计数。 */
async function executeBaseToolCall(
  call: ToolCallInvocation,
  cwd: string,
  extraMap: Map<string, NonNullable<RunAgentOptions['extraTools']>[number]>
): Promise<ToolExecutionOutcome> {
  const innerCalls = { [call.toolName]: 1 };

  try {
    const output = await runBaseTool(call, cwd, extraMap);
    return { output, ok: true, innerCalls };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { output: `Error: ${message}`, ok: false, error: message, innerCalls };
  }
}

/** 按工具名分发到内置文件/Shell 原语或外部领域工具执行，返回字符串结果。 */
async function runBaseTool(
  call: ToolCallInvocation,
  cwd: string,
  extraMap: Map<string, NonNullable<RunAgentOptions['extraTools']>[number]>
): Promise<string> {
  switch (call.toolName) {
    case 'read':
      return execRead(cwd, readInputSchema.parse(call.input));
    case 'write':
      return execWrite(cwd, writeInputSchema.parse(call.input));
    case 'edit':
      return execEdit(cwd, editInputSchema.parse(call.input));
    case 'bash': {
      const res = await execBash(cwd, bashInputSchema.parse(call.input), { cleanEnv: true });
      return `Exit code: ${res.exitCode}\n\n${res.output}`;
    }
    default: {
      const extra = extraMap.get(call.toolName);
      if (!extra) throw new Error(`Unknown tool: ${call.toolName}`);
      const res = await extra.execute((call.input ?? {}) as Record<string, unknown>);
      return typeof res === 'string' ? res : JSON.stringify(res ?? null);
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
