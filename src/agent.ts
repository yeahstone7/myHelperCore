import { generateText, stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { localModel, OMLX_MODEL } from './model.ts';
import { QuickJsRunner } from './sandbox/runner.ts';
import type { DomainToolSpec } from './tools.ts';

export interface RunAgentOptions {
  cwd: string;
  prompt: string;
  maxSteps?: number;
  verbose?: boolean;
  extraTools?: DomainToolSpec[];
  /** Discover domain tool schemas at runtime via tools.list() instead of injecting them into the prompt. */
  deferDomainSchemas?: boolean;
  /** Optional extra instructions appended to the system prompt. */
  extraInstructions?: string;
}

export interface ToolCallMetric {
  step: number;
  toolName: string;
  durationMs: number;
  ok: boolean;
  error?: string;
  innerCalls?: Record<string, number>;
}

export interface StepMetric {
  stepNumber: number;
  wallMs: number;
  toolExecMs: number;
  llmMs: number;
  finishReason: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  textTokens: number;
  toolCalls: number;
  toolNames: string[];
}

export interface AgentRunResult {
  model: string;
  cwd: string;
  wallTimeMs: number;
  llmTimeMs: number;
  toolTimeMs: number;
  stepCount: number;
  totalToolCalls: number;
  innerHelperCalls: Record<string, number>;
  toolErrors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  textTokens: number;
  totalTokens: number;
  finalFinishReason: string;
  finalText: string;
  steps: StepMetric[];
  toolCalls: ToolCallMetric[];
}

/**
 * 统计模型在各轮中实际尝试发起的工具调用总数（包含被 SDK 拦截未执行的无效调用）。
 */
export function requestedCalls(run: AgentRunResult): number {
  return run.steps.reduce((total, step) => total + step.toolCalls, 0);
}

/**
 * 拼装 Agent 系统提示词：声明唯一工具 run_js、沙箱内可用 JS 接口、调度与质量规则，以及可选领域工具说明。
 */
export function buildSystemPrompt(options: RunAgentOptions): string {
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
 * 启动一次完整的 Agent 会话：创建 QuickJS 沙箱运行器、注册唯一 run_js 工具、驱动多轮推理并汇总指标，结束时回收 Worker。
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentRunResult> {
  const { cwd, prompt, maxSteps = 40, verbose = false } = options;
  const runner = new QuickJsRunner(cwd, options.extraTools);

  const runStart = performance.now();
  const steps: StepMetric[] = [];
  const toolCalls: ToolCallMetric[] = [];
  const innerHelperCalls: Record<string, number> = {
    read: 0,
    write: 0,
    edit: 0,
    bash: 0,
    list_tools: 0,
    call_tool: 0,
  };

  let currentStep = 0;
  let stepStartMs = performance.now();
  let currentStepToolMs = 0;
  let toolErrors = 0;

  const tools = {
    run_js: tool({
      description:
        'Run an async JavaScript function body in a fresh QuickJS WASM sandbox. Use await tools.read/write/edit/bash, then return a value or log output.',
      inputSchema: z.object({
        code: z.string().describe('JavaScript source code to execute'),
        timeout: z.number().optional().describe('Timeout in seconds (default 60)'),
      }),
      execute: async ({ code, timeout }, { abortSignal }) => {
        const timeoutSec = timeout && Number.isFinite(timeout) && timeout > 0 ? timeout : 60;
        const res = await runner.run(code, timeoutSec, abortSignal);
        currentStepToolMs += res.durationMs;
        for (const [k, v] of Object.entries(res.innerCalls)) {
          innerHelperCalls[k] = (innerHelperCalls[k] ?? 0) + v;
        }
        const ok = res.exitCode === 0;
        if (!ok) toolErrors++;
        toolCalls.push({
          step: currentStep,
          toolName: 'run_js',
          durationMs: res.durationMs,
          ok,
          ...(ok ? {} : { error: `JavaScript exited with code ${res.exitCode}` }),
          innerCalls: res.innerCalls,
        });
        return `Exit code: ${res.exitCode}\n\n${res.output}`;
      },
    }),
  };

  try {
    const result = await generateText({
      model: localModel,
      system: buildSystemPrompt(options),
      prompt,
      tools,
      stopWhen: stepCountIs(maxSteps),
      onStepStart: ({ stepNumber }) => {
        currentStep = stepNumber;
        stepStartMs = performance.now();
        currentStepToolMs = 0;
      },
      onStepFinish: (event) => {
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
          console.log(
            `[step ${event.stepNumber + 1}] ${(wallMs / 1000).toFixed(2)}s (llm=${(llmMs / 1000).toFixed(2)}s tool=${(toolExecMs / 1000).toFixed(2)}s) | in=${inputTokens} (cache=${cacheReadTokens}) out=${outputTokens} | tools=[${toolNames.join(', ')}]`
          );
        }
      },
    });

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
      finalFinishReason: result.finishReason,
      finalText: result.text,
      steps,
      toolCalls,
    };
  } finally {
    await runner.close();
  }
}
