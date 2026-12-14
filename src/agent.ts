import { stepCountIs, streamText, tool, type ModelMessage, type StepResult, type ToolSet } from 'ai';
import { z } from 'zod';
import { localModel, OMLX_MODEL } from './model.ts';
import { QuickJsRunner } from './sandbox/runner.ts';
import type { AgentRunResult, RunAgentOptions, RunState } from './type/agent.ts';

/**
 * 主函数：启动一次完整的 QuickJS 沙箱 Agent 会话并汇总结果，结束时自动释放 Worker。
 * 主流程：createRunState -> createRunJsTools -> buildSystemPrompt -> streamText(onChunk / recordStepEnd) -> buildRunResult。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, maxSteps = 40, verbose = false, streamConsumer } = options;
  const initialMessages: ModelMessage[] =
    options.messages !== undefined ? options.messages : [{ role: 'user', content: options.prompt }];
  const runner = new QuickJsRunner(cwd, options.extraTools);
  const state = createRunState();
  const tools = createRunJsTools(runner, state);

  // 启动流式多轮推理循环，在 onChunk 中转交 StreamConsumer 消费，结束或异常时均冲刷并释放 Worker
  try {
    let streamError: unknown;
    const result = streamText({
      model: localModel,
      instructions: buildSystemPrompt(options),
      messages: initialMessages,
      tools,
      stopWhen: stepCountIs(maxSteps),
      onChunk: streamConsumer ? ({ chunk }) => streamConsumer.consume(chunk) : undefined,
      // 记录首个真实流错误，避免 streamText 以泛化的 NoOutputGeneratedError 掩盖根因
      onError: ({ error }) => {
        streamError ??= error;
      },
      onStepStart: ({ stepNumber }) => {
        state.currentStep = stepNumber;
        state.stepStartMs = performance.now();
        state.currentStepToolMs = 0;
      },
      onStepEnd: (event) => {
        recordStepEnd(event, state, verbose);
      },
    });

    // 主动驱动整条流消费完（保证全部 onChunk 回调执行完毕），再提取最终收敛原因与文本
    await result.consumeStream();
    try {
      const [finalFinishReason, finalText] = await Promise.all([result.finishReason, result.text]);
      if (streamError !== undefined) throw streamError;
      return buildRunResult(cwd, state, finalFinishReason, finalText);
    } catch (error) {
      throw streamError ?? error;
    }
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

/** 构造暴露给大模型的唯一工具 `run_js`，将脚本交由 QuickJsRunner 执行并累加统计。 */
function createRunJsTools(runner: QuickJsRunner, state: RunState) {
  return {
    run_js: tool({
      description:
        'Run an async JavaScript function body in a fresh QuickJS WASM sandbox. Use await tools.read/write/edit/bash, then return a value or log output.',
      inputSchema: z.object({
        code: z.string().describe('JavaScript source code to execute'),
        timeout: z.number().optional().describe('Timeout in seconds (default 60)'),
      }),
      execute: async ({ code, timeout }, { abortSignal }) => {
        // 校验超时参数（非法值回退 60s）并提交脚本到沙箱执行
        const isValidTimeout = timeout !== undefined && Number.isFinite(timeout) && timeout > 0;
        const timeoutSec = isValidTimeout ? timeout : 60;
        const res = await runner.run(code, timeoutSec, abortSignal);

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
      },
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

/** 记录单轮推理结束后的耗时与 Token 指标，并在开启 verbose 时打印进度。 */
function recordStepEnd(event: StepResult<ToolSet>, state: RunState, verbose: boolean) {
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
      `[step ${event.stepNumber + 1}] ${(wallMs / 1000).toFixed(2)}s (llm=${(llmMs / 1000).toFixed(2)}s tool=${(toolExecMs / 1000).toFixed(2)}s) | in=${inputTokens} (cache=${cacheReadTokens}) out=${outputTokens} | tools=[${toolNames.join(', ')}]`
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
