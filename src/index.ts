import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runAgent } from './agent.ts';
import { ConsoleStreamConsumer } from './consumer/console.ts';
import { requestedCalls } from './metrics.ts';

/** CLI 主入口：解析命令行参数、校验工作区目录、执行单次 Agent 会话并输出正文与统计摘要。 */
async function main() {
  // 解析命令行选项（--cwd / --verbose / -h）与位置任务文本
  const { values, positionals } = parseArgs({
    options: {
      cwd: { type: 'string', default: '.' },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  // 帮助模式或缺少任务参数时打印用法，非主动求助则置失败退出码
  if (values.help || !positionals.length) {
    console.log('npm run agent -- [--cwd=DIR] [--verbose] "your task"');
    console.log('Runs local file tools and shell commands with your permissions. Use a trusted workspace.');
    if (!values.help) process.exitCode = 1;
    return;
  }

  // 归一化工作区路径并校验目标为已存在的目录
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');

  // 执行流式会话：由 ConsoleStreamConsumer 实时输出全部事件（正文走 stdout，其余走 stderr），最后补打统计摘要
  const consumer = new ConsoleStreamConsumer();
  const run = await runAgent({
    cwd,
    prompt: positionals.join(' '),
    verbose: values.verbose,
    streamConsumer: consumer,
  });
  if (!consumer.hasTextOutput && run.finalText) {
    console.log(run.finalText);
  }
  console.error(
    `[myHelper] ${run.stepCount} rounds, ${requestedCalls(run)} attempts, ${run.totalToolCalls} executed, ${run.totalTokens} tokens, ${(run.wallTimeMs / 1000).toFixed(2)}s, finish=${run.finalFinishReason}`
  );
  if (run.finalFinishReason !== 'stop') process.exitCode = 1;
}

await main();
