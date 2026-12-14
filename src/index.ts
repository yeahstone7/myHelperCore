// CLI 入口：解析 --cwd / --verbose 与任务提示词，启动单次 Agent 运行并输出最终结果与统计摘要。
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { requestedCalls, runAgent } from './agent.ts';

const { values, positionals } = parseArgs({
  options: {
    cwd: { type: 'string', default: '.' },
    verbose: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
  allowPositionals: true,
});

if (values.help || !positionals.length) {
  console.log('npm run agent -- [--cwd=DIR] [--verbose] "your task"');
  console.log('Runs local file tools and shell commands with your permissions. Use a trusted workspace.');
  if (!values.help) process.exitCode = 1;
} else {
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');
  const run = await runAgent({ cwd, prompt: positionals.join(' '), verbose: values.verbose });
  console.log(run.finalText);
  console.error(
    `[myHelper] ${run.stepCount} rounds, ${requestedCalls(run)} attempts, ${run.totalToolCalls} executed, ${run.totalTokens} tokens, ${(run.wallTimeMs / 1000).toFixed(2)}s, finish=${run.finalFinishReason}`
  );
  if (run.finalFinishReason !== 'stop') process.exitCode = 1;
}
