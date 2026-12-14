// 主线程（QuickJsRunner）与 QuickJS Worker 线程之间的消息协议定义。

/** 主线程下发给 Worker 的单次脚本执行指令（含输出字节/行数上限与超时时间）。 */
export interface RunMessage {
  type: 'run';
  runId: number;
  code: string;
  /** 允许回传的最大 UTF-8 字节数。 */
  maxBytes: number;
  maxLines: number;
  /** 单次脚本超时时间（毫秒）。 */
  timeoutMs: number;
}

/** Worker 内脚本通过 tools.* 发起的宿主工具调用请求。 */
export interface CallMessage {
  type: 'call';
  runId: number;
  /** 单次脚本内递增的工具调用序号，用于配对并发异步回包。 */
  id: number;
  name: string;
  args: Record<string, unknown>;
}

/** 主线程执行完宿主工具后回传给 Worker 的结果或错误信息。 */
export interface ReplyMessage {
  type: 'reply';
  runId: number;
  /** 对应 CallMessage.id 的调用序号。 */
  id: number;
  ok: boolean;
  /** ok 为 true 时为 JSON 序列化后的结果字符串；为 false 时为错误消息文本。 */
  payload: string;
}

/** Worker 在脚本执行结束或出错后回传的最终退出码与聚合输出。 */
export interface DoneMessage {
  type: 'done';
  runId: number;
  /** 退出码：0 表示成功，1 表示语法/运行错误，124 表示超时。 */
  exitCode: number;
  output: string;
}
