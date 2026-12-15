import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startPiTuiApp } from './tui/app.ts';

/**
 * pi-tui 交互式主入口：解析命令行参数、校验工作区并启动原生终端 TUI 会话。
 * 主流程：parseArgs -> stat(cwd) -> startPiTuiApp()。
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      cwd: { type: 'string', default: '.' },
      skills: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log('npm run tui -- [--cwd=DIR] [--skills=DIR]');
    console.log('Launch the interactive pi-tui interface for myHelperCore.');
    return;
  }

  const cwd = resolve(values.cwd);
  if (!(await stat(cwd)).isDirectory()) {
    throw new Error('Expected a workspace directory');
  }

  await startPiTuiApp({ cwd, skillsDir: values.skills });
}

await main();
