import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultModel, parseReasoningEffort } from './models/index.ts';
import { startPiTuiApp } from './tui/app.ts';

/**
 * pi-tui 交互式主入口：解析命令行参数、校验工作区并启动原生终端 TUI 会话（支持 `--resume` 恢复历史）。
 * 主流程：parseArgs -> stat(cwd) -> startPiTuiApp()。
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cwd: { type: 'string', default: '.' },
      model: { type: 'string', short: 'm' },
      'reasoning-effort': { type: 'string' },
      resume: { type: 'string', short: 'r' },
      fork: { type: 'boolean', default: false },
      skills: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log(
      'npm run tui -- [--cwd=DIR] [--model=<provider>/<model>] [--reasoning-effort=none|low|medium|high|max|xhigh] [--resume=last|<id>|<path>] [--fork] [--skills=DIR]'
    );
    console.log(
      `Launch the interactive pi-tui interface for myHelperCore (default: ${defaultModel.fullId} [${defaultModel.defaultCallOptions.reasoningEffort ?? 'default'}]).`
    );
    return;
  }

  const reasoningEffort = values['reasoning-effort']
    ? parseReasoningEffort(values['reasoning-effort'])
    : undefined;
  if (values['reasoning-effort'] && !reasoningEffort) {
    throw new Error(
      `Invalid --reasoning-effort value: ${values['reasoning-effort']} (expected one of: none, low, medium, high, max, xhigh)`
    );
  }

  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) {
    throw new Error('Expected a workspace directory');
  }

  await startPiTuiApp({
    cwd,
    ...(values.model ? { model: values.model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(values.resume !== undefined ? { resume: values.resume } : {}),
    ...(values.fork ? { fork: true } : {}),
    skillsDir: values.skills,
  });
}

await main();
