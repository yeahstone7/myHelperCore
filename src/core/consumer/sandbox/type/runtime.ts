import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSRuntime,
} from 'quickjs-emscripten';

/** 单次 QuickJS 脚本执行的返回结果。 */
export interface ScriptResult {
  /** 退出码：0 表示成功，1 表示语法/运行错误，124 表示超时。 */
  exitCode: number;
  output: string;
  durationMs: number;
  /** 本次脚本内部各宿主工具的调用次数统计。 */
  innerCalls: Record<string, number>;
}

/** QuickJsRunner 沙箱运行器的可选输出捕获上限配置。 */
export interface QuickJsRunnerOptions {
  /** 单次脚本允许从 Worker 捕获回传的最大 UTF-8 字节数（默认 50 KiB）。 */
  maxOutputBytes?: number;
  /** 单次脚本允许从 Worker 捕获回传的最大行数（默认 2000 行）。 */
  maxOutputLines?: number;
}

/** Worker 内当前正在执行的脚本上下文状态，用于匹配异步回包。 */
export interface ActiveRun {
  runId: number;
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  /** 以调用序号为键缓存等待主线程回复的 QuickJS Promise。 */
  pending: Map<number, QuickJSDeferredPromise>;
  parseJsonFn: QuickJSHandle;
}

/** 单次脚本对应的 QuickJS Runtime、Context 及超时截止时间戳。 */
export interface SandboxHandles {
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  /** 本次脚本执行的绝对超时时间戳（毫秒）。 */
  deadline: number;
}

/** 引导脚本返回给宿主侧保留的只读函数句柄集合。 */
export interface SandboxBindings {
  /** 沙箱启动时缓存的原始 JSON.parse 句柄，防止被脚本篡改全局 JSON 对象。 */
  parseJsonFn: QuickJSHandle;
  /** 将脚本最终返回值统一输出到日志缓冲区的收尾函数句柄。 */
  finishFn: QuickJSHandle;
}

/** 带容量上限的输出收集器接口。 */
export interface OutputBuffer {
  emit: (value: string) => void;
  build: (failure: string) => string;
}

/** 单次沙箱求值后的退出码与错误信息。 */
export interface EvalOutcome {
  exitCode: number;
  failure: string;
}
