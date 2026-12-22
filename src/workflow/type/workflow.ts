import type {
  AgentPromptInput,
  AgentRunResult,
  AgentRuntimeOptions,
  BaseAgentEvent,
  EventBus,
} from '../../core/contract/index.ts';

/** 单个 DAG 节点的最终执行状态。 */
export type WorkflowNodeStatus = 'completed' | 'skipped' | 'failed';

/** 整场 DAG 工作流的最终状态。 */
export type WorkflowStatus = 'completed' | 'failed' | 'aborted';

/** 节点执行失败时的图调度策略：立即急停其余在途节点，或仅跳过受影响下游并跑完无关分支。 */
export type WorkflowErrorPolicy = 'fail-fast' | 'continue';

/** 工作流启动时的领域事件。 */
export interface WorkflowStartedEvent extends BaseAgentEvent {
  type: 'workflow.started';
  payload: {
    workflowId: string;
    nodeIds: string[];
  };
}

/** 单个 DAG 节点开始执行时的领域事件。 */
export interface WorkflowNodeStartedEvent extends BaseAgentEvent {
  type: 'workflow.node.started';
  payload: {
    workflowId: string;
    nodeId: string;
    deps: string[];
  };
}

/** 单个 DAG 节点结束（完成、跳过或失败）时的领域事件。 */
export interface WorkflowNodeCompletedEvent extends BaseAgentEvent {
  type: 'workflow.node.completed';
  payload: {
    workflowId: string;
    nodeId: string;
    status: WorkflowNodeStatus;
    durationMs: number;
    error?: string;
  };
}

/** 整场 DAG 工作流收尾时的领域事件。 */
export interface WorkflowCompletedEvent extends BaseAgentEvent {
  type: 'workflow.completed';
  payload: {
    workflowId: string;
    status: WorkflowStatus;
    durationMs: number;
    completedCount: number;
    skippedCount: number;
    failedCount: number;
  };
}

// 通过 TypeScript 开放事件映射增强向 EventBus 挂载 workflow.* 强类型事件，Core 本身对此保持零依赖
declare module '../../core/contract/event.ts' {
  interface ExtensionEventMap {
    'workflow.started': WorkflowStartedEvent;
    'workflow.node.started': WorkflowNodeStartedEvent;
    'workflow.node.completed': WorkflowNodeCompletedEvent;
    'workflow.completed': WorkflowCompletedEvent;
  }
}

/** 单个 DAG 节点的执行结果记录。 */
export interface WorkflowNodeOutcome {
  readonly nodeId: string;
  readonly status: WorkflowNodeStatus;
  readonly output?: unknown;
  readonly error?: string;
  readonly durationMs: number;
}

/** 传递给节点条件判断与执行函数的运行时上下文。 */
export interface WorkflowNodeContext<TInput = unknown> {
  /** 当前工作流运行实例唯一标识。 */
  readonly workflowId: string;
  /** 当前正在执行的节点 ID。 */
  readonly nodeId: string;
  /** 整场工作流的初始输入。 */
  readonly input: TInput;
  /** 全部已完成上游节点的产出映射（按 nodeId 索引）。 */
  readonly results: Readonly<Record<string, unknown>>;
  /** 全部已落定节点的完整状态快照（含 skipped / failed）。 */
  readonly outcomes: Readonly<Record<string, WorkflowNodeOutcome>>;
  /** 可选：工作流级取消信号（外部 abort 或 fail-fast 失败时触发）。 */
  readonly signal?: AbortSignal;
  /** 工作流级事件总线（已注册 `workflow.*` 事件校验器）。 */
  readonly bus: EventBus;
  /** 读取指定已完成上游节点的产出；若该节点尚未完成则抛出明确错误。 */
  getResult<T = unknown>(nodeId: string): T;
}

/** 极简 DAG 节点契约：支持显式依赖边、可选条件守卫与任意同步/异步执行逻辑。 */
export interface WorkflowNode<TInput = unknown, TOutput = unknown> {
  /** 图内唯一节点标识。 */
  readonly id: string;
  /** 上游依赖节点 ID 列表（省略或空数组表示根节点，可立即并行启动）。 */
  readonly deps?: readonly string[];
  /** 可选：条件边守卫；返回 false 时本节点标记为 skipped，不执行 run()。 */
  readonly when?: (ctx: WorkflowNodeContext<TInput>) => boolean | Promise<boolean>;
  /**
   * 为 true 时，即使部分上游依赖被 skipped 仍允许进入本节点（常用于条件分支后的菱形汇合节点）；
   * 默认 false（任意上游 skipped 或 failed 时本节点自动级联跳过）。
   */
  readonly runOnSkippedDeps?: boolean;
  /** 节点执行体（可以是纯数据变换，也可以是通过 createAgentNode 封装的 AgentRuntime 节点）。 */
  readonly run: (ctx: WorkflowNodeContext<TInput>) => Promise<TOutput> | TOutput;
}

/** 执行一次 DAG 工作流的可选调度配置。 */
export interface WorkflowRunOptions {
  /** 可选：自定义工作流运行 ID（省略时自动生成短 UUID）。 */
  workflowId?: string;
  /** 最大并发在途节点数，默认不限（Infinity）。 */
  concurrency?: number;
  /** 可选：外部取消信号，触发后停止调度未启动节点并透传给在途节点。 */
  signal?: AbortSignal;
  /** 可选：外部注入的事件总线，便于订阅或落盘 `workflow.*` 领域事件。 */
  eventBus?: EventBus;
  /** 节点抛错时的容错策略：默认 `'fail-fast'`，可选 `'continue'` 仅跳过受影响下游。 */
  onNodeError?: WorkflowErrorPolicy;
}

/** 一次完整 DAG 工作流运行的汇总结果。 */
export interface WorkflowRunResult {
  readonly workflowId: string;
  readonly status: WorkflowStatus;
  readonly durationMs: number;
  /** 各节点实际落定（completed / skipped / failed）的先后顺序。 */
  readonly executionOrder: readonly string[];
  /** 全部节点的详细状态与耗时映射。 */
  readonly outcomes: Readonly<Record<string, WorkflowNodeOutcome>>;
  /** 仅包含 `completed` 节点的产出映射，便于快速读取最终结果。 */
  readonly outputs: Readonly<Record<string, unknown>>;
}

/** 将 `AgentRuntime` 封装为单个 DAG 节点的配置契约（零依赖 Session）。 */
export interface AgentWorkflowNodeOptions<TInput = unknown, TOutput = AgentRunResult> {
  /** 图内唯一节点标识。 */
  id: string;
  /** 上游依赖节点 ID 列表。 */
  deps?: readonly string[];
  /** 可选：条件边守卫。 */
  when?: (ctx: WorkflowNodeContext<TInput>) => boolean | Promise<boolean>;
  /** 允许上游被跳过时仍执行（菱形汇合场景）。 */
  runOnSkippedDeps?: boolean;
  /** 底层 `AgentRuntime` 构造配置（静态对象或根据上游上下文动态生成）。 */
  runtime:
    | AgentRuntimeOptions
    | ((ctx: WorkflowNodeContext<TInput>) => AgentRuntimeOptions | Promise<AgentRuntimeOptions>);
  /** 发给本节点的任务提示词（静态字符串或基于上游节点结果动态拼装的文本/消息数组）。 */
  prompt:
    | string
    | AgentPromptInput
    | ((ctx: WorkflowNodeContext<TInput>) => string | AgentPromptInput | Promise<string | AgentPromptInput>);
  /** 可选：从 `AgentRunResult` 投影本节点向下游暴露的精简输出（默认直接返回完整 `AgentRunResult`）。 */
  selectOutput?: (result: AgentRunResult, ctx: WorkflowNodeContext<TInput>) => TOutput;
}
