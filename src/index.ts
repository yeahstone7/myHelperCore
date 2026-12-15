import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runAgent } from './core/agent.ts';
import { ConsoleStreamConsumer } from './core/consumer/console.ts';
import { requestedCalls } from './core/shared/metrics.ts';
import { createSkillFeature, loadSkillsFromDirs } from './features/skill/index.ts';

const REPO_SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url));

/**
 * CLI 主入口：解析命令行参数、校验工作区、自动加载 skills 目录下的技能，
 * 执行单次 Agent 会话并输出正文（stdout）与统计摘要（stderr）。
 */
async function main() {
  // 解析命令行选项（--cwd / --skills / --verbose / -h）与位置任务文本
  const { values, positionals } = parseArgs({
    options: {
      cwd: { type: 'string', default: '.' },
      skills: { type: 'string' },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  // 帮助模式或缺少任务参数时打印用法，非主动求助则置失败退出码
  if (values.help || !positionals.length) {
    console.log('npm run agent -- [--cwd=DIR] [--skills=DIR] [--verbose] "your task"');
    console.log('Runs local file tools and shell commands with your permissions. Use a trusted workspace.');
    if (!values.help) process.exitCode = 1;
    return;
  }

  // 归一化工作区路径、校验目录存在并自动加载内置及工作区 skills/ 目录
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');

  const skillDirs = values.skills ? [resolve(values.skills)] : [REPO_SKILLS_DIR, resolve(cwd, 'skills')];
  const skills = await loadSkillsFromDirs(skillDirs);

  // 执行流式会话：由 ConsoleStreamConsumer 实时输出全部事件（正文走 stdout，其余走 stderr），最后补打统计摘要
  const consumer = new ConsoleStreamConsumer();
  const run = await runAgent({
    cwd,
    prompt: positionals.join(' '),
    verbose: values.verbose,
    streamConsumer: consumer,
    ...(skills.length > 0 ? { features: [createSkillFeature(skills)] } : {}),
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
