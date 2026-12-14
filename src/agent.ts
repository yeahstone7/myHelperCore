import { tool, type ModelMessage, type StepResult, type ToolSet } from 'ai';
import { z } from 'zod';
import { localModel, OMLX_MODEL } from './model.ts';
import { QuickJsRunner } from './sandbox/runner.ts';
import { CompositeStreamConsumer, streamModelStep, ToolCallConsumer } from './stream.ts';
import type { AgentLoopOutcome, AgentRunResult, RunAgentOptions, RunState } from './type/agent.ts';
import type { StreamConsumer, ToolCallInvocation } from './type/stream.ts';

/**
 * 主函数：启动一次完整的 QuickJS 沙箱 Agent 会话并汇总结果，结束时自动冲刷消费端并释放 Worker。
 * 主流程：createRunState -> createRunJsToolSchema -> buildSystemPrompt -> runAgentLoop(streamModelStep / executeRunJsCall / recordStepEnd) -> buildRunResult。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer } = options;
  const messages: ModelMessage[] =
    options.messages !== undefined ? [...options.messages] : [{ role: 'user', content: options.prompt }];
  const runner = new QuickJsRunner(cwd, options.extraTools);
  const state = createRunState();
  const tools = createRunJsToolSchema();
  const instructions = buildSystemPrompt(options);

  // 运行自建显式 AgentLoop，结束或异常时均保证冲刷流消费者并回收 Worker
  try {
    const { finalFinishReason, finalText } = await runAgentLoop(
      messages,
      instructions,
      tools,
      runner,
      state,
      maxSteps,
      verbose,
      streamConsumer
    );

    return buildRunResult(cwd, state, finalFinishReason, finalText);
  } finally {
    await streamConsumer?.flush?.();
    await runner.close();
  }
}

/** 初始化单次会话的运行期统计状态容器。 */
function createRunState(): RunState {
  return {
    runStart: performance.now(),
    steps: [],
    toolCalls: [],
    innerHelperCalls: {
      read: 0,
      write: 0,
      edit: 0,
      bash: 0,
      list_tools: 0,
      call_tool: 0,
    },
    currentStep: 0,
    stepStartMs: performance.now(),
    currentStepToolMs: 0,
    toolErrors: 0,
  };
}

/** 构造暴露给大模型的唯一工具 `run_js` 声明（仅声明 Schema，不挂 execute，由 ToolCallConsumer 统一消费执行）。 */
function createRunJsToolSchema(): ToolSet {
  return {
    run_js: tool({
      description:
        'Run an async JavaScript function body in a fresh QuickJS WASM sandbox. Use await tools.read/write/edit/bash, then return a value or log output.',
      inputSchema: runJsInputSchema,
    }),
  };
}

/** 拼装系统提示词：声明唯一工具 run_js、沙箱内 JS 接口、调度与质量规则，以及可选外部工具说明。 */
function buildSystemPrompt(options: RunAgentOptions): string {
  const { cwd, extraTools = [], deferDomainSchemas, extraInstructions } = options;
  const sections = [
    'You are a coding assistant running inside myHelper.',
    'CRITICAL: Your ONLY registered tool is `run_js`. NEVER call `tools.read`, `tools.write`, `tools.edit`, `tools.bash`, `read`, `write`, `edit`, or `bash` directly as tool names.',
    'Every action MUST be executed by calling `run_js({ code })`, passing the JavaScript body of an async function (use `await` and `return`, no Markdown fences).',
    'Each `run_js` call runs in a fresh QuickJS WASM sandbox with fresh globals; workspace files persist. Standard ECMAScript is available; no Node imports, `require`, `process`, timers, or `fetch`.',
    '',
    'Inside `run_js` JavaScript code, these pre-bound globals are available:',
    '```js',
    '// await tools.read({ path, offset?, limit? }) -> string (1-indexed; capped at 2000 lines / 50 KiB)',
    '// await tools.write({ path, content }) -> string (create or overwrite a file)',
    '// await tools.edit({ path, edits: [{ oldText, newText }] }) -> string (each oldText must match uniquely)',
    '// await tools.bash({ command, timeout? }) -> { exitCode, output, truncated, durationMs } (check exitCode)',
    '// sha256(utf8String) -> hex; console.log(...); text(value); return value;',
    'const [pkg, ls] = await Promise.all([tools.read({ path: "package.json" }), tools.bash({ command: "ls src" })]);',
    'return { pkg, ls: ls.output };',
    '```',
    '',
    'Scheduling & Quality Rules:',
    '- You own tool scheduling: plan each phase and batch related operations into ONE `run_js` script instead of one-operation-per-turn round-trips.',
    '- Minimize LLM turns WITHOUT sacrificing correctness or verification.',
    '- Concurrency vs. order: run independent reads/queries concurrently with `Promise.all`; run dependent edits/writes and build/test commands sequentially inside the same `run_js` call.',
    '- Process data inside QuickJS: parse, join, filter, aggregate, and compute exact 1-based line numbers in JS, returning only concise structured evidence instead of dumping raw files or API pages.',
    '- Quality first: always read actual files before editing, check `exitCode` and test outputs before concluding, never guess numbers or line numbers, and `await` every tool call before returning.',
    '- Do not repeat unchanged checks. Once verified, give a concise final answer.',
  ];

  // 注入可选领域工具说明：延迟模式仅列命名空间摘要，否则内联完整 Schema
  if (extraTools.length) {
    sections.push(
      '',
      'Domain tools are also called ONLY inside `run_js` via:',
      '- `await tools.list({ query?, namespace? })` -> matching domain tool specs',
      '- `await tools.call(name, args)` -> parsed JSON result (never call domain tool names directly as LLM tools; paginate and aggregate inside one `run_js` script).'
    );
    if (deferDomainSchemas) {
      const namespaces = new Set(extraTools.map((t) => t.namespace ?? 'default'));
      sections.push(
        `${extraTools.length} domain tools in namespaces: ${[...namespaces].join(', ')}. Discover with \`await tools.list()\`.`
      );
    } else {
      for (const t of extraTools) {
        sections.push(`- ${t.name}: ${t.description} Input: ${JSON.stringify(t.inputSchema)}`);
      }
    }
  }

  if (extraInstructions) sections.push(extraInstructions);
  sections.push('<cwd>', cwd, '</cwd>');
  return sections.join('\n');
}

/**
 * 显式 AgentLoop：每轮驱动一次单步模型 Producer，将所有产出统一交给 Consumer（展示 + 工具执行）消费，
 * 收齐本轮工具结果后写回消息历史，直至模型不再请求工具或达到 maxSteps 上限。
 */
async function runAgentLoop(
  messages: ModelMessage[],
  instructions: string,
  tools: ToolSet,
  runner: QuickJsRunner,
  state: RunState,
  maxSteps: number,
  verbose: boolean,
  observer?: StreamConsumer
): Promise<AgentLoopOutcome> {
  // 组装统一消费链路：先交外部观察者打印，再交 ToolCallConsumer 消费并执行合法 tool-call
  const toolConsumer = new ToolCallConsumer({
    execute: (call) => executeRunJsCall(call, runner, state),
    observer,
    mode: 'sequential',
  });
  const consumer: StreamConsumer = observer
    ? new CompositeStreamConsumer([observer, toolConsumer])
    : toolConsumer;

  let finalFinishReason = 'other';
  let finalText = '';

  for (let step = 0; step < maxSteps; step++) {
    state.currentStep = step;
    state.stepStartMs = performance.now();
    state.currentStepToolMs = 0;

    // 1. 驱动单步模型 Producer，流式输出实时流经组合 Consumer（打印 + 执行工具）
    const output = await streamModelStep({
      model: localModel,
      instructions,
      messages,
      tools,
      consumer,
    });

    // 2. 收齐本轮工具执行结果并记录单轮耗时与 Token 指标
    const toolResults = await toolConsumer.drainResults();
    recordStepEnd(step, output.step, state, verbose);
    finalFinishReason = output.finishReason;
    finalText = output.text;

    // 3. 若本轮无任何工具调用尝试，说明模型已自然收敛，退出主循环
    if (output.step.toolCalls.length === 0) break;

    // 4. 将本轮 assistant 回复与工具结果写回对话历史，进入下一轮推理
    messages.push(...output.responseMessages);
    if (toolResults.length > 0) {
      messages.push({ role: 'tool', content: toolResults });
    }
  }

  return { finalFinishReason, finalText };
}

/** 执行单次 `run_js` 工具调用，交由 QuickJsRunner 运行脚本并累加耗时、内部工具分布与失败数。 */
async function executeRunJsCall(
  call: ToolCallInvocation,
  runner: QuickJsRunner,
  state: RunState
): Promise<string> {
  if (call.toolName !== 'run_js') {
    throw new Error(`Unexpected tool: ${call.toolName}`);
  }

  // 解析参数、校验超时（非法值回退 60s）并提交脚本到沙箱执行
  const { code, timeout } = runJsInputSchema.parse(call.input);
  const isValidTimeout = timeout !== undefined && Number.isFinite(timeout) && timeout > 0;
  const timeoutSec = isValidTimeout ? timeout : 60;
  const res = await runner.run(code, timeoutSec);

  // 累加单轮耗时与沙箱内部工具调用计数
  state.currentStepToolMs += res.durationMs;
  for (const [k, v] of Object.entries(res.innerCalls)) {
    state.innerHelperCalls[k] = (state.innerHelperCalls[k] ?? 0) + v;
  }

  // 记录本次 run_js 顶层调用明细与失败数
  const ok = res.exitCode === 0;
  const error = ok ? undefined : `JavaScript exited with code ${res.exitCode}`;
  if (!ok) state.toolErrors++;
  state.toolCalls.push({
    step: state.currentStep,
    toolName: 'run_js',
    durationMs: res.durationMs,
    ok,
    ...(error ? { error } : {}),
    innerCalls: res.innerCalls,
  });

  return `Exit code: ${res.exitCode}\n\n${res.output}`;
}

/** 记录单轮推理结束后的耗时与 Token 指标，并在开启 verbose 时打印进度。 */
function recordStepEnd(
  stepNumber: number,
  event: StepResult<ToolSet>,
  state: RunState,
  verbose: boolean
) {
  // 拆分本轮 LLM 推理耗时与工具执行耗时，并提取各类 Token 明细
  const wallMs = Math.round(performance.now() - state.stepStartMs);
  const toolExecMs = state.currentStepToolMs;
  const llmMs = Math.max(0, wallMs - toolExecMs);
  const inputTokens = event.usage.inputTokens ?? 0;
  const cacheReadTokens = event.usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const outputTokens = event.usage.outputTokens ?? 0;
  const reasoningTokens = event.usage.outputTokenDetails?.reasoningTokens ?? 0;
  const textTokens = event.usage.outputTokenDetails?.textTokens ?? 0;
  const toolNames = event.toolCalls.map((tc) => tc.toolName);

  state.steps.push({
    stepNumber,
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
      `[step ${stepNumber + 1}] ${(wallMs / 1000).toFixed(2)}s (llm=${(llmMs / 1000).toFixed(2)}s tool=${(toolExecMs / 1000).toFixed(2)}s) | in=${inputTokens} (cache=${cacheReadTokens}) out=${outputTokens} | tools=[${toolNames.join(', ')}]`
    );
  }
}

/** 汇总所有轮次指标，生成最终返回给调用方的 AgentRunResult。 */
function buildRunResult(
  cwd: string,
  state: RunState,
  finalFinishReason: string,
  finalText: string
): AgentRunResult {
  // 跨轮次汇总端到端耗时、工具耗时与各维度 Token 用量
  const wallTimeMs = Math.round(performance.now() - state.runStart);
  const toolTimeMs = state.steps.reduce((acc, s) => acc + s.toolExecMs, 0);
  const llmTimeMs = Math.max(0, wallTimeMs - toolTimeMs);
  const inputTokens = state.steps.reduce((acc, s) => acc + s.inputTokens, 0);
  const cacheReadTokens = state.steps.reduce((acc, s) => acc + s.cacheReadTokens, 0);
  const outputTokens = state.steps.reduce((acc, s) => acc + s.outputTokens, 0);
  const reasoningTokens = state.steps.reduce((acc, s) => acc + s.reasoningTokens, 0);
  const textTokens = state.steps.reduce((acc, s) => acc + s.textTokens, 0);

  return {
    model: OMLX_MODEL,
    cwd,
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

/** run_js 工具的入参校验 Schema（供模型声明与消费端校验复用）。 */
const runJsInputSchema = z.object({
  code: z.string().describe('JavaScript source code to execute'),
  timeout: z.number().optional().describe('Timeout in seconds (default 60)'),
});
