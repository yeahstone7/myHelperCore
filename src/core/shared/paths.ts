import os from 'node:os';
import path from 'node:path';

/**
 * 解析 myHelperCore 的全局运行时根目录（默认 `~/.myhelper`，可通过 `MYHELPER_HOME` 环境变量覆盖）。
 * 集中存放会话日志（`logs/`）、超长输出落盘（`tool-outputs/`）等内部文件，避免污染目标项目目录。
 */
export function getMyHelperHome(): string {
  const override = process.env.MYHELPER_HOME?.trim();
  return path.resolve(override || path.join(os.homedir(), '.myhelper'));
}

/** 返回全局会话日志目录（`<MYHELPER_HOME>/logs`）。 */
export function getDefaultLogsDir(): string {
  return path.join(getMyHelperHome(), 'logs');
}

/** 返回全局超长工具输出落盘目录（`<MYHELPER_HOME>/tool-outputs`）。 */
export function getDefaultToolOutputsDir(): string {
  return path.join(getMyHelperHome(), 'tool-outputs');
}

/** 返回云端实时模型目录（`models.dev`）的本地磁盘缓存路径（`<MYHELPER_HOME>/cache/models-dev.json`）。 */
export function getDefaultModelsCachePath(): string {
  return path.join(getMyHelperHome(), 'cache', 'models-dev.json');
}

/** 返回用户级模型与本地节点配置文件路径（`<MYHELPER_HOME>/models.json`）。 */
export function getDefaultModelsConfigPath(): string {
  return path.join(getMyHelperHome(), 'models.json');
}
