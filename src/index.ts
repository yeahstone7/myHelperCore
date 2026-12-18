import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createAgentSession } from './core/agent.ts';
import { ConsoleStreamConsumer } from './core/consumer/console.ts';
import type { AgentFeature, AgentRunResult, AgentSessionOptions } from './core/contract/index.ts';
import { requestedCalls } from './core/shared/metrics.ts';
import { createChecklistFeature, type ChecklistChangeEvent } from './features/checklist/index.ts';
import { createJsonlLoggerFeature } from './features/logger/index.ts';
import { createSkillFeature, loadSkillsFromDirs } from './features/skill/index.ts';

const REPO_SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url));

/**
 * CLI 主入口：解析命令行参数、校验工作区并按需加载 skills/；
 * 传入任务文本或 `--prompt-file` 时执行单次大循环后退出，否则启动长驻 AgentSession 交互式大循环。
 * 主流程：parseArgs -> loadSkills -> createAgentSession -> runOneShot | runInteractiveLoop -> session.close()。
 */
async function main() {
  // 解析命令行选项（--cwd / --skills / --no-skills / --max-steps / --prompt-file / --log-dir / --result-json / --verbose / -h）
  const { values, positionals } = parseArgs({
    options: {
      cwd: { type: 'string', default: '.' },
      skills: { type: 'string' },
      'no-skills': { type: 'boolean', default: false },
      'max-steps': { type: 'string' },
      'prompt-file': { type: 'string' },
      'log-dir': { type: 'string' },
      'result-json': { type: 'string' },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log(
      'npm run agent -- [--cwd=DIR] [--skills=DIR | --no-skills] [--max-steps=N] [--prompt-file=FILE] [--log-dir=DIR] [--result-json=FILE] [--verbose] ["your task"]'
    );
    console.log('Omit the task to start an interactive multi-turn session (type /exit or Ctrl+D to quit).');
    console.log('Runs local file tools and shell commands with your permissions. Use a trusted workspace.');
    return;
  }

  // 归一化工作区路径、校验目录存在并加载可选 skills/ 目录
  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error('Expected a workspace directory');

  const maxSteps = parseMaxSteps(values['max-steps']);
  const skillDirs = values['no-skills']
    ? []
    : values.skills
      ? [resolve(values.skills)]
      : [REPO_SKILLS_DIR, resolve(cwd, 'skills')];
  const skills = skillDirs.length > 0 ? await loadSkillsFromDirs(skillDirs) : [];
  const logger = createJsonlLoggerFeature({
    cwd,
    ...(values['log-dir'] ? { logDir: resolve(values['log-dir']) } : {}),
  });
  const checklist = createChecklistFeature({
    onChange: printCliChecklistUpdate,
  });
  const features: AgentFeature[] = [logger, checklist];
  if (skills.length > 0) features.push(createSkillFeature(skills));

  const consumer = new ConsoleStreamConsumer();
  const sessionOptions: AgentSessionOptions = {
    cwd,
    maxSteps,
    verbose: values.verbose,
    streamConsumer: consumer,
    features,
  };

  const oneShotPrompt = values['prompt-file']
    ? await readFile(resolve(values['prompt-file']), 'utf8')
    : positionals.length > 0
      ? positionals.join(' ')
      : null;

  if (oneShotPrompt !== null) {
    await runOneShot(
      sessionOptions,
      consumer,
      oneShotPrompt,
      logger.filePath,
      values['result-json'] ? resolve(values['result-json']) : undefined
    );
  } else {
    await runInteractiveLoop(
      sessionOptions,
      consumer,
      skills.map((s) => s.name),
      logger.filePath
    );
  }
}

/** 单次模式：创建会话、发送一条外部 user.message 触发一轮大循环并在完成后自动关闭。 */
async function runOneShot(
  options: AgentSessionOptions,
  consumer: ConsoleStreamConsumer,
  prompt: string,
  logFilePath: string,
  resultJsonPath?: string
): Promise<void> {
  const session = await createAgentSession(options);
  try {
    const run = await session.send({ prompt });
    await session.whenIdle();
    printRunOutputAndStats(run, consumer);
    console.error(`[myHelper] log: ${logFilePath}`);
    if (resultJsonPath) {
      await mkdir(dirname(resultJsonPath), { recursive: true });
      await writeFile(
        resultJsonPath,
        JSON.stringify({ ...run, logFilePath }, null, 2) + '\n',
        'utf8'
      );
    }
    if (run.finalFinishReason !== 'stop') process.exitCode = 1;
  } finally {
    await session.close();
  }
}

/** 交互式大循环模式：长驻 AgentSession 监听终端输入，每回车一次发射一条 user.message 驱动一轮推理。 */
async function runInteractiveLoop(
  options: AgentSessionOptions,
  consumer: ConsoleStreamConsumer,
  skillNames: string[],
  logFilePath: string
): Promise<void> {
  const session = await createAgentSession(options);
  const unsubCompact = session.bus.on('context.compacted', (event) => {
    const { strategy, reason, removedSnippetIds, usage } = event.payload;
    const inTok = usage?.inputTokens ?? 0;
    const cacheRead = usage?.inputTokenDetails?.cacheReadTokens ?? 0;
    console.error(
      `[myHelper] context compacted (${strategy}, ${reason}, ${removedSnippetIds.length} snippets -> summary, in=${inTok}, cache=${cacheRead})`
    );
  });
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const skillsLabel = skillNames.length > 0 ? skillNames.join(', ') : 'none';
  console.error(
    `[myHelper] interactive session ready (cwd=${options.cwd}, skills=[${skillsLabel}], log=${logFilePath}). Type /compact [focus], /exit or Ctrl+D.`
  );

  try {
    while (true) {
      let line: string;
      try {
        line = await rl.question('\n> ');
      } catch {
        break;
      }

      const prompt = line.trim();
      if (!prompt) continue;
      if (prompt === '/exit' || prompt === '/quit') break;

      if (prompt === '/compact' || prompt.startsWith('/compact ')) {
        const focus = prompt.slice('/compact'.length).trim() || undefined;
        try {
          const res = await session.compact?.(focus);
          if (!res?.compacted) console.error('[myHelper] nothing to compact yet.');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[myHelper compact error] ${message}`);
        }
        continue;
      }

      // 单轮大循环异常不击垮整场会话，汇报错误后继续等待下一条外部输入
      try {
        const run = await session.send({ prompt });
        printRunOutputAndStats(run, consumer);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[myHelper error] ${message}`);
      }
    }
  } finally {
    unsubCompact();
    rl.close();
    await session.close();
  }
}

/** 校验并解析 `--max-steps` 正整数参数，未指定时默认 40。 */
function parseMaxSteps(raw: string | undefined): number {
  if (raw === undefined) return 40;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid --max-steps value: ${raw}`);
  }
  return parsed;
}

/** 补打未被流式输出的最终正文（走 stdout），并将本轮大循环统计摘要写入 stderr。 */
function printRunOutputAndStats(run: AgentRunResult, consumer: ConsoleStreamConsumer): void {
  if (!consumer.hasTextOutput && run.finalText) {
    console.log(run.finalText);
  }
  console.error(
    `[myHelper] ${run.stepCount} rounds, ${requestedCalls(run)} attempts, ${run.totalToolCalls} executed, ${run.totalTokens} tokens, ${(run.wallTimeMs / 1000).toFixed(2)}s, finish=${run.finalFinishReason}`
  );
}

/** 在 CLI 模式下将任务清单进度变更简洁输出至 stderr（不污染 stdout 主输出）。 */
function printCliChecklistUpdate(event: ChecklistChangeEvent): void {
  const { items, counts, closed } = event;
  if (items.length === 0) return;
  const active = items.find((item) => item.status === 'in_progress');
  const suffix = closed ? ' · closed' : active ? ` · active: ${active.title}` : '';
  console.error(`[myHelper checklist] ${counts.done}/${counts.total} done${suffix}`);
}

await main();
