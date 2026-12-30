import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { CodeModeContextOptions } from './type/context.ts';
import { FrozenPrefixContext } from './frozen-prefix-context.ts';
import { SnippetContext } from './snippet-context.ts';

/** 构造 Code-Mode（单工具 `run_js`）模式所需的双视图上下文（逻辑视图 SnippetContext + 冻结前缀视图 FrozenPrefixContext）。 */
export function createCodeModeContext(options: CodeModeContextOptions): FrozenPrefixContext {
  const logical = new SnippetContext({
    instructions: buildCodeModeSystemPrompt(options),
    tools: createRunJsToolSchema(),
  });
  return new FrozenPrefixContext(logical);
}

/** 构造暴露给大模型的唯一工具 `run_js` 声明（仅含 Schema，不挂 execute，由消费层执行）。 */
function createRunJsToolSchema(): ToolSet {
  return {
    run_js: tool({
      description:
        'Run an async JavaScript function body in a fresh QuickJS WASM sandbox. Use await tools.read/write/edit/bash, then return a value or log output.',
      inputSchema: runJsInputSchema,
    }),
  };
}

/** 拼装 Code-Mode 系统提示词：声明唯一工具 run_js、沙箱内全局接口、调度与质量规则及可选领域工具。 */
function buildCodeModeSystemPrompt(options: CodeModeContextOptions): string {
  const { cwd, extraTools = [], deferDomainSchemas, extraInstructions } = options;

  const sections = [
    'You are a coding assistant running inside myHelper.',
    'CRITICAL: Your ONLY registered tool is `run_js`. NEVER call `tools.read`, `tools.write`, `tools.edit`, `tools.bash`, `read`, `write`, `edit`, or `bash` directly as tool names.',
    'Every action MUST be executed by calling `run_js({ reason, code })`, passing the JavaScript body of an async function (use `await` and `return`, no Markdown fences).',
    'Emit AT MOST ONE `run_js` tool call per turn. NEVER issue multiple parallel `run_js` tool calls in the same turn — run independent reads/queries concurrently inside ONE `run_js` script using `Promise.all(...)`.',
    'Before each `run_js` call, ALWAYS set `reason` to evaluate the previous turn honestly: `"explore"` (no concrete conclusion yet or initial discovery — need further investigation), `"fix"` (the previous turn introduced a problem or an earlier problem remains unresolved), or `"build"` (optimistic with a clear path forward, actively advancing toward the goal).',
    'Each `run_js` call runs in a fresh QuickJS WASM sandbox with fresh globals; workspace files persist. Standard ECMAScript is available; no Node imports, `require`, `process`, timers, or `fetch`.',
    'NEVER declare a local variable named `tools` (e.g. `const tools = ...` or `const [..., tools] = ...`); doing so shadows the global `tools` object in a JS TDZ and throws `ReferenceError: tools is not initialized`.',
    '',
    'Inside `run_js` JavaScript code, these pre-bound globals are available:',
    '```js',
    '// Relative paths resolve against <cwd>; absolute paths (e.g. /tmp/...) are also accepted.',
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
    '- Output budget: any `run_js` output larger than 10 KiB is saved to the global `~/.myhelper/tool-outputs/` directory (outside `<cwd>`) and returned as a head/tail index card with its full path. Read offloaded files with restraint and strictly on demand (targeted `offset`/`limit` or JS filtering), never dump whole offloaded files back into context.',
    '- Quality first: always read actual files before editing, check `exitCode` and test outputs before concluding, never guess numbers or line numbers, and `await` every tool call before returning.',
    '- Do not repeat unchanged checks. Once verified, give a concise final answer.',
  ];

  // 注入可选领域工具说明：延迟模式仅列命名空间摘要，否则内联完整 Schema
  if (extraTools.length > 0) {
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

/** `run_js` 工具的入参校验 Schema。 */
const runJsInputSchema = z.object({
  reason: z
    .enum(['explore', 'fix', 'build'])
    .describe(
      'Evaluation of the previous turn before this call: "explore" (no concrete conclusion yet, further exploration needed), "fix" (previous turn introduced an issue or an earlier issue remains unresolved), or "build" (optimistic, clear path advancing toward the goal).'
    ),
  code: z.string().describe('JavaScript source code to execute'),
  timeout: z.number().optional().describe('Timeout in seconds (default 60)'),
});
