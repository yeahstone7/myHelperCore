// 主线程（QuickJsRunner）与 QuickJS Worker 线程之间的消息协议定义。

/** 主线程下发给 Worker 的单次脚本执行指令（含输出字节/行数上限与超时时间）。 */
export interface RunMessage {
  type: 'run';
  runId: number;
  code: string;
  maxBytes: number;
  maxLines: number;
  timeoutMs: number;
}

/** Worker 内脚本通过 tools.* 发起的宿主工具调用请求。 */
export interface CallMessage {
  type: 'call';
  runId: number;
  id: number;
  name: string;
  args: Record<string, unknown>;
}

/** 主线程执行完宿主工具后回传给 Worker 的结果或错误信息。 */
export interface ReplyMessage {
  type: 'reply';
  runId: number;
  id: number;
  ok: boolean;
  payload: string;
}

/** Worker 在脚本执行结束或出错后回传的最终退出码与聚合输出。 */
export interface DoneMessage {
  type: 'done';
  runId: number;
  exitCode: number;
  output: string;
}
