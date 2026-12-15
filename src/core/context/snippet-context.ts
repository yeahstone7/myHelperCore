import type { ModelMessage, ToolResultPart, ToolSet } from 'ai';
import type {
  AgentContext,
  AgentPromptInput,
  BlockSnippet,
  ContextSnippet,
  EventSource,
  ModelStepCompletedEvent,
  SessionStartedEvent,
  SnippetRemovedEvent,
  SnippetUpsertedEvent,
  StepMaterial,
  ToolCompletedEvent,
  TurnSnippet,
  Unsubscribe,
  UserMessageEvent,
} from '../contract/index.ts';
import type { SnippetContextOptions } from './type/context.ts';

/**
 * 事件驱动的上下文聚合器（原材料层实现）：
 * 主动订阅 EventSource，将用户消息、模型轮次、工具结果与通用语义块事件聚合为 ContextSnippet[]，
 * 并在每轮 prepare() 时按 instruction / timeline 槽位投影渲染为发给模型的 StepMaterial。
 */
export class SnippetContext implements AgentContext {
  private readonly tools: ToolSet;
  /** 有序上下文基本单元集合：所有领域事件最终均投影落盘在此处。 */
  private readonly snippets: ContextSnippet[] = [];
  /** 按轮次暂存本步已落定的工具结果，待 model.step.completed 到达时封箱成原子 TurnSnippet。 */
  private readonly pendingToolResults = new Map<number, ToolResultPart[]>();
  /** 暂存步内动态注入的 timeline 槽位 BlockSnippet，等本步 TurnSnippet 封箱后紧随追加以保护 KV Cache。 */
  private readonly pendingAfterTurn: ContextSnippet[] = [];
  /** 当前正在执行中的推理轮次编号（prepare 置位，model.step.completed 复位）。 */
  private inFlightStep: number | null = null;
  private detachCurrent?: Unsubscribe;
  private messageSeq = 0;

  /** 初始化上下文聚合器，将核心系统指令写入基础 InstructionSnippet。 */
  constructor(options: SnippetContextOptions) {
    this.tools = options.tools;
    this.snippets.push({
      id: 'instruction:base',
      kind: 'instruction',
      slot: 'instruction',
      content: options.instructions,
      createdAt: Date.now(),
      source: 'context',
    });
  }

  /** 主动订阅事件源并绑定全部领域事件聚合器；重复挂载时自动解绑旧订阅。 */
  attach(source: EventSource): Unsubscribe {
    this.detachCurrent?.();

    const unsubscribers: Unsubscribe[] = [
      source.on('session.started', (e) => this.onSessionStarted(e)),
      source.on('user.message', (e) => this.onUserMessage(e)),
      source.on('tool.completed', (e) => this.onToolCompleted(e)),
      source.on('model.step.completed', (e) => this.onModelStepCompleted(e)),
      source.on('snippet.upserted', (e) => this.onSnippetUpserted(e)),
      source.on('snippet.removed', (e) => this.onSnippetRemoved(e)),
    ];

    const detach: Unsubscribe = () => {
      for (const unsub of unsubscribers) unsub();
      if (this.detachCurrent === detach) {
        this.detachCurrent = undefined;
      }
    };
    this.detachCurrent = detach;

    return detach;
  }

  /** 标记上下文进入第 step 轮推理态，使步内动态 timeline 片段延后至本步封箱后追加。 */
  beginStep(step: number): void {
    this.inFlightStep = step;
  }

  /** 为第 step 轮将当前 Snippet[] 投影渲染为不可变的 StepMaterial 快照。 */
  prepare(step: number): StepMaterial {
    this.beginStep(step);
    const { instructions, messages } = renderSnippets(this.snippets);

    return {
      instructions,
      messages,
      tools: this.tools,
    };
  }

  /** 返回当前已聚合的全部 Snippet 浅拷贝快照，便于外部审计与持久化。 */
  getSnippets(): readonly ContextSnippet[] {
    return [...this.snippets];
  }

  /** 返回当前 timeline 槽位投影后的 ModelMessage 数组快照，便于测试与续聊读取。 */
  getMessages(): ModelMessage[] {
    return renderSnippets(this.snippets).messages;
  }

  /** 处理 session.started 事件：原地更新 instruction:base，保证事件回放可幂等恢复原始系统指令。 */
  private onSessionStarted(event: SessionStartedEvent): void {
    this.upsertSnippet({
      id: 'instruction:base',
      kind: 'instruction',
      slot: 'instruction',
      content: event.payload.instructions,
      createdAt: event.timestamp,
      source: event.source,
    });
  }

  /** 处理 user.message 事件：拷贝消息数组封装为 MessageSnippet，若正处步内则暂存待本步封箱后追加。 */
  private onUserMessage(event: UserMessageEvent): void {
    const snippet: ContextSnippet = {
      id: `message:${++this.messageSeq}`,
      kind: 'message',
      slot: 'timeline',
      messages: [...event.payload.messages],
      createdAt: event.timestamp,
      source: event.source,
    };

    if (this.inFlightStep !== null) {
      replaceById(this.pendingAfterTurn, snippet);
      return;
    }
    this.snippets.push(snippet);
  }

  /** 处理 tool.completed 事件：按轮次暂存工具结果分片，等待同轮模型回复到达后原子封箱。 */
  private onToolCompleted(event: ToolCompletedEvent): void {
    const bucket = this.pendingToolResults.get(event.step) ?? [];
    bucket.push(event.payload.record.resultPart);
    this.pendingToolResults.set(event.step, bucket);
  }

  /** 处理 model.step.completed 事件：取出同轮工具结果封箱为原子 TurnSnippet，并冲刷步内延迟块。 */
  private onModelStepCompleted(event: ModelStepCompletedEvent): void {
    const toolResults = this.pendingToolResults.get(event.step) ?? [];
    this.pendingToolResults.delete(event.step);

    const turn: TurnSnippet = {
      id: `turn:${event.step}`,
      kind: 'turn',
      slot: 'timeline',
      step: event.step,
      assistantMessages: [...event.payload.responseMessages],
      toolResults,
      createdAt: event.timestamp,
      source: event.source,
    };
    this.upsertSnippet(turn);

    // 将本步执行期间动态注入的 timeline 语义块紧随 TurnSnippet 之后写入，保持时间线有序且不破坏前缀缓存
    while (this.pendingAfterTurn.length > 0) {
      this.upsertSnippet(this.pendingAfterTurn.shift()!);
    }
    this.inFlightStep = null;
  }

  /** 处理 snippet.upserted 事件：构造通用 BlockSnippet，步内动态 timeline 块先暂存待本步封箱后追加。 */
  private onSnippetUpserted(event: SnippetUpsertedEvent): void {
    const slot = event.payload.slot ?? 'timeline';
    const snippet: BlockSnippet = {
      id: event.payload.id,
      kind: 'block',
      slot,
      tag: event.payload.tag,
      ...(event.payload.attrs ? { attrs: { ...event.payload.attrs } } : {}),
      content: event.payload.content,
      createdAt: event.timestamp,
      source: event.source,
    };

    if (slot === 'timeline' && this.inFlightStep !== null) {
      replaceById(this.pendingAfterTurn, snippet);
      return;
    }
    this.upsertSnippet(snippet);
  }

  /** 处理 snippet.removed 事件：从已聚合列表与步内暂存列表中同步移除指定 ID 的 Snippet。 */
  private onSnippetRemoved(event: SnippetRemovedEvent): void {
    removeById(this.snippets, event.payload.id);
    removeById(this.pendingAfterTurn, event.payload.id);
  }

  /** 按 Snippet ID 原地更新或追加，避免同 ID 片段或重放轮次产生重复项。 */
  private upsertSnippet(snippet: ContextSnippet): void {
    replaceById(this.snippets, snippet);
  }
}

/** 将二选一的 prompt 或 messages 归一化为独立的 ModelMessage 数组副本，供发射 user.message 事件使用。 */
export function normalizePromptInput(input: AgentPromptInput): ModelMessage[] {
  if (input.messages !== undefined) {
    return [...input.messages];
  }
  return [{ role: 'user', content: input.prompt }];
}

/** 将 Snippet 集合按 instruction / timeline 两个槽位投影渲染为系统指令文本与消息序列。 */
function renderSnippets(snippets: readonly ContextSnippet[]): {
  instructions: string;
  messages: ModelMessage[];
} {
  const instructionParts: string[] = [];
  const messages: ModelMessage[] = [];

  // 按槽位分别投影：instruction 拼成稳定前缀，timeline 按序展开为标准 ModelMessage
  for (const snippet of snippets) {
    if (snippet.slot === 'instruction') {
      if (snippet.kind === 'instruction') {
        instructionParts.push(snippet.content);
      } else if (snippet.kind === 'block') {
        instructionParts.push(formatBlockSnippet(snippet));
      }
      continue;
    }
    messages.push(...renderTimelineSnippet(snippet));
  }

  return {
    instructions: instructionParts.join('\n\n'),
    messages,
  };
}

/** 将单个 timeline 槽位的 Snippet 展开为对应的 ModelMessage 数组片段（供逻辑与冻结双视图共享）。 */
export function renderTimelineSnippet(snippet: ContextSnippet): ModelMessage[] {
  switch (snippet.kind) {
    case 'message':
      return [...snippet.messages];
    case 'turn': {
      const out: ModelMessage[] = [...snippet.assistantMessages];
      if (snippet.toolResults.length > 0) {
        out.push({ role: 'tool', content: [...snippet.toolResults] });
      }
      return out;
    }
    case 'block':
      return [{ role: 'user', content: formatBlockSnippet(snippet) }];
    default:
      return [];
  }
}

/** 将通用 BlockSnippet 格式化为带 XML 边界标签与可选属性的结构化文本块。 */
export function formatBlockSnippet(block: BlockSnippet): string {
  const attrPairs = Object.entries(block.attrs ?? {}).map(([k, v]) => `${k}="${escapeAttr(v)}"`);
  const openTag = attrPairs.length > 0 ? `<${block.tag} ${attrPairs.join(' ')}>` : `<${block.tag}>`;
  return `${openTag}\n${block.content}\n</${block.tag}>`;
}

/** 转义 XML 属性值中的双引号与换行，防止破坏标签边界结构。 */
function escapeAttr(value: string): string {
  return value.replace(/"/g, '&quot;').replace(/\r?\n/g, ' ');
}

/** 在数组中按 ID 原地覆盖已有 Snippet，不存在时追加到末尾。 */
function replaceById(list: ContextSnippet[], snippet: ContextSnippet): void {
  const idx = list.findIndex((item) => item.id === snippet.id);
  if (idx >= 0) {
    list[idx] = snippet;
  } else {
    list.push(snippet);
  }
}

/** 从数组中移除指定 ID 的 Snippet。 */
function removeById(list: ContextSnippet[], id: string): void {
  const idx = list.findIndex((item) => item.id === id);
  if (idx >= 0) {
    list.splice(idx, 1);
  }
}
