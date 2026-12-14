// Message protocol between the main thread (QuickJsRunner) and the QuickJS Worker thread.

export interface RunMessage {
  type: 'run';
  runId: number;
  code: string;
  maxBytes: number;
  maxLines: number;
  timeoutMs: number;
}

export interface CallMessage {
  type: 'call';
  runId: number;
  id: number;
  name: string;
  args: Record<string, unknown>;
}

export interface ReplyMessage {
  type: 'reply';
  runId: number;
  id: number;
  ok: boolean;
  payload: string;
}

export interface DoneMessage {
  type: 'done';
  runId: number;
  exitCode: number;
  output: string;
}
