import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { RunAgentOptions } from '../contract/agent.ts';
import { SnippetContext } from './snippet-context.ts';

/** 构造 Code-Mode（单工具 `run_js`）模式所需的事件驱动 SnippetContext。 */
export function createCodeModeContext(options: RunAgentOptions): SnippetContext {
  return new SnippetContext({
    instructions: buildCodeModeSystemPrompt(options),
    tools: createRunJsToolSchema(),
  });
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

/** 拼装 Code-Mode 系统提示词：声明唯一工具 run_js、沙箱内全局接口、调度与质量规则、领域工具与按需 Skill 目录。 */
function buildCodeModeSystemPrompt(options: RunAgentOptions): string {
  const { cwd, extraTools = [], skills = [], deferDomainSchemas, extraInstructions } = options;
  const onDemandSkills = skills.filter((s) => !s.alwaysActive);
  const hasDomainTools = extraTools.length > 0 || onDemandSkills.length > 0;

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
  if (hasDomainTools) {
    sections.push(
      '',
      'Domain tools are also called ONLY inside `run_js` via:',
      '- `await tools.list({ query?, namespace? })` -> matching domain tool specs',
      '- `await tools.call(name, args)` -> parsed JSON result (never call domain tool names directly as LLM tools; paginate and aggregate inside one `run_js` script).'
    );
    if (deferDomainSchemas) {
      const namespaces = new Set(extraTools.map((t) => t.namespace ?? 'default'));
      if (onDemandSkills.length > 0) namespaces.add('skill');
      const totalCount = extraTools.length + (onDemandSkills.length > 0 ? 2 : 0);
      sections.push(
        `${totalCount} domain tools in namespaces: ${[...namespaces].join(', ')}. Discover with \`await tools.list()\`.`
      );
    } else {
      for (const t of extraTools) {
        sections.push(`- ${t.name}: ${t.description} Input: ${JSON.stringify(t.inputSchema)}`);
      }
    }
  }

  // 注入按需 Skill 目录（仅列名称与简介，正文在激活后作为 SkillSnippet 注入上下文）
  if (onDemandSkills.length > 0) {
    sections.push(
      '',
      'Available on-demand skills (activate via `await tools.call("skill__activate", { name })`, unload via `await tools.call("skill__deactivate", { name })`):'
    );
    for (const skill of onDemandSkills) {
      sections.push(`- ${skill.name}: ${skill.description}`);
    }
  }

  if (extraInstructions) sections.push(extraInstructions);
  sections.push('<cwd>', cwd, '</cwd>');
  return sections.join('\n');
}

/** `run_js` 工具的入参校验 Schema。 */
const runJsInputSchema = z.object({
  code: z.string().describe('JavaScript source code to execute'),
  timeout: z.number().optional().describe('Timeout in seconds (default 60)'),
});
