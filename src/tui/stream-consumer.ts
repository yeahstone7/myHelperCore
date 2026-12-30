import { Box, Markdown, Spacer, Text, type TUI } from '@earendil-works/pi-tui';
import type { StreamChunk, StreamConsumer, ToolTraceSnapshot } from '../core/contract/index.ts';
import { createMarkdownTheme, styles } from './theme.ts';
import type { PiTuiStreamConsumerOptions, ToolCardRecord } from './type/tui.ts';

const MAX_TOOL_OUTPUT_LINES = 14;
const MAX_CODE_PREVIEW_LINES = 8;

/**
 * pi-tui 实时流式展示消费者：
 * 将 Core 吐出的思考流、工具调用/结果与正文 Markdown 实时渲染到 TUI 历史容器，
 * 并借助 pi-tui 的差异渲染实现零闪烁增量刷新。
 */
export class PiTuiStreamConsumer implements StreamConsumer {
  private readonly tui: TUI;
  private readonly transcript: PiTuiStreamConsumerOptions['transcript'];
  private readonly onStatus?: (message: string) => void;
  private readonly markdownTheme = createMarkdownTheme();
  private readonly toolCards = new Map<string, ToolCardRecord>();

  private activeThoughtText: Text | null = null;
  private thoughtBuffer = '';
  private activeMarkdown: Markdown | null = null;
  private textBuffer = '';
  private emittedText = false;
  /** 最近一次从上下文层消费到的独立 `toolTrace` 只读快照。 */
  private latestToolTrace?: ToolTraceSnapshot;

  /** 绑定顶层 TUI、对话历史容器与状态文案回调。 */
  constructor(options: PiTuiStreamConsumerOptions) {
    this.tui = options.tui;
    this.transcript = options.transcript;
    this.onStatus = options.onStatus;
  }

  /** 返回当前推理步是否已向 TUI 流式渲染过正文内容。 */
  get hasTextOutput(): boolean {
    return this.emittedText;
  }

  /** 返回最近一次从上下文层消费到的独立 `toolTrace` 只读快照。 */
  get toolTrace(): ToolTraceSnapshot | undefined {
    return this.latestToolTrace;
  }

  /** 消费上下文层推送的最新 `toolTrace` 只读快照，供 TUI 组件或调试面板直接读取。 */
  consumeToolTrace(toolTrace: ToolTraceSnapshot): void {
    this.latestToolTrace = toolTrace;
  }

  /** 在外部新大循环开始前重置流式组件引用，保证每轮输出视觉边界清晰。 */
  resetTurn(): void {
    this.activeThoughtText = null;
    this.thoughtBuffer = '';
    this.activeMarkdown = null;
    this.textBuffer = '';
    this.emittedText = false;
  }

  /** 逐条消费流式分片并实时更新对应的 TUI 组件，完成后触发差异重绘。 */
  consume(chunk: StreamChunk): void {
    switch (chunk.type) {
      case 'start':
        this.activeThoughtText = null;
        this.thoughtBuffer = '';
        this.activeMarkdown = null;
        this.textBuffer = '';
        this.emittedText = false;
        this.onStatus?.('Thinking...');
        return;
      case 'reasoning-delta':
        this.appendThought(chunk.text);
        return;
      case 'reasoning-end':
        this.activeThoughtText = null;
        return;
      case 'tool-call':
        if (chunk.invalid || chunk.providerExecuted) return;
        this.addToolCard(chunk.toolCallId, chunk.toolName, chunk.input);
        return;
      case 'tool-result':
        this.finishToolCard(chunk.toolCallId, chunk.output);
        return;
      case 'tool-error':
        this.failToolCard(chunk.toolCallId, chunk.error);
        return;
      case 'text-delta':
        this.appendMarkdown(chunk.text);
        return;
      case 'text-end':
        this.activeMarkdown = null;
        return;
      case 'error':
        this.transcript.addChild(new Text(styles.boldRed(`✗ Stream error: ${formatError(chunk.error)}`), 1, 0));
        this.tui.requestRender();
        return;
      default:
        return;
    }
  }

  /** 补渲染未被流式输出的最终正文（兜底模型非流式返回场景）。 */
  renderFallbackText(text: string): void {
    if (this.emittedText || !text) return;
    this.transcript.addChild(new Spacer(1));
    this.transcript.addChild(new Markdown(text, 1, 0, this.markdownTheme));
    this.tui.requestRender();
  }

  /** 增量追加思考过程文本，采用暗淡斜体展示避免喧宾夺主。 */
  private appendThought(delta: string): void {
    if (!delta) return;
    this.thoughtBuffer += delta;
    if (!this.activeThoughtText) {
      this.transcript.addChild(new Spacer(1));
      this.activeThoughtText = new Text('', 1, 0);
      this.transcript.addChild(this.activeThoughtText);
      this.onStatus?.('Reasoning...');
    }
    this.activeThoughtText.setText(formatThoughtBlock(this.thoughtBuffer));
    this.tui.requestRender();
  }

  /** 创建一张运行中的工具调用卡片（带脚本首行标题与精简代码预览）。 */
  private addToolCard(toolCallId: string, toolName: string, input: unknown): void {
    const title = formatToolTitle(toolName, input);
    const codePreview = extractCodePreview(toolName, input);
    const box = new Box(1, 0, styles.cardBg);
    const text = new Text(renderToolCardContent('running', title, codePreview), 0, 0);
    box.addChild(text);

    this.transcript.addChild(new Spacer(1));
    this.transcript.addChild(box);
    this.toolCards.set(toolCallId, { toolName, title, codePreview, box, text });

    this.onStatus?.(`Running ${toolName}...`);
    this.tui.requestRender();
  }

  /** 用工具执行输出更新已有工具卡片状态（自动识别非零退出码标红）。 */
  private finishToolCard(toolCallId: string, output: unknown): void {
    const card = this.toolCards.get(toolCallId);
    if (!card) return;

    const outputText = formatToolOutput(output);
    const failed = outputText.startsWith('Exit code: ') && !outputText.startsWith('Exit code: 0');
    const status = failed ? 'failed' : 'completed';
    card.text.setText(renderToolCardContent(status, card.title, card.codePreview, outputText));
    this.onStatus?.('Thinking...');
    this.tui.requestRender();
  }

  /** 将执行抛错的工具卡片标红并展示错误摘要。 */
  private failToolCard(toolCallId: string, error: unknown): void {
    const card = this.toolCards.get(toolCallId);
    if (!card) return;

    card.text.setText(renderToolCardContent('failed', card.title, card.codePreview, formatError(error)));
    this.onStatus?.('Thinking...');
    this.tui.requestRender();
  }

  /** 增量追加助手正文并实时触发 pi-tui Markdown 渲染。 */
  private appendMarkdown(delta: string): void {
    if (!delta) return;
    this.emittedText = true;
    this.textBuffer += delta;
    if (!this.activeMarkdown) {
      this.transcript.addChild(new Spacer(1));
      this.activeMarkdown = new Markdown(this.textBuffer, 1, 0, this.markdownTheme);
      this.transcript.addChild(this.activeMarkdown);
      this.onStatus?.('Responding...');
    } else {
      this.activeMarkdown.setText(this.textBuffer);
    }
    this.tui.requestRender();
  }
}

/** 将思考流格式化为带淡灰竖线前缀的紧凑块。 */
function formatThoughtBlock(raw: string): string {
  const trimmed = raw.trim();
  const lines = trimmed.split('\n');
  const header = styles.gray(styles.italic('💭 thinking'));
  const body = lines.map((line) => styles.gray(styles.italic(`│ ${line}`))).join('\n');
  return `${header}\n${body}`;
}

/** 渲染单张工具调用卡片的标题、可选脚本预览与截断后的执行输出。 */
function renderToolCardContent(
  status: 'running' | 'completed' | 'failed',
  title: string,
  codePreview?: string,
  output?: string
): string {
  const badge =
    status === 'running'
      ? styles.yellow('⟳')
      : status === 'completed'
        ? styles.boldGreen('✓')
        : styles.boldRed('✗');
  const lines = [`${badge} ${styles.bold(title)}`];

  if (codePreview) {
    lines.push(styles.gray(codePreview));
  }
  if (output !== undefined) {
    lines.push(styles.dim('─'.repeat(40)));
    lines.push(truncateLines(output, MAX_TOOL_OUTPUT_LINES));
  }

  return lines.join('\n');
}

/** 提取工具标题（对 run_js 附带可选 reason 彩色标签并摘取首行非注释语句，避免卡片过于抽象）。 */
function formatToolTitle(toolName: string, input: unknown): string {
  if (toolName === 'run_js' && typeof input === 'object' && input !== null && 'code' in input) {
    const record = input as { code: unknown; reason?: unknown };
    const reasonTag = formatReasonBadge(record.reason);
    const prefix = reasonTag ? `run_js ${reasonTag}` : 'run_js';
    const code = String(record.code);
    const firstLine = code
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('//'));
    if (firstLine) {
      const preview = firstLine.length > 64 ? `${firstLine.slice(0, 61)}...` : firstLine;
      return `${prefix} · ${preview}`;
    }
    return prefix;
  }
  return toolName;
}

/** 将 `run_js` 的 `reason` 枚举值渲染为区分语义的彩色标签（无效或缺失时返回空串）。 */
function formatReasonBadge(reason: unknown): string {
  if (reason === 'explore') return styles.cyan('[explore]');
  if (reason === 'fix') return styles.yellow('[fix]');
  if (reason === 'build') return styles.green('[build]');
  return '';
}

/** 提取 run_js 脚本的前几行作为简洁预览。 */
function extractCodePreview(toolName: string, input: unknown): string | undefined {
  if (toolName !== 'run_js' || typeof input !== 'object' || input === null || !('code' in input)) {
    return undefined;
  }
  const code = String((input as { code: unknown }).code).trim();
  if (!code) return undefined;
  return truncateLines(code, MAX_CODE_PREVIEW_LINES);
}

/** 将超长文本按行数截断，保留前 maxLines 行并附加剩余行数提示。 */
function truncateLines(text: string, maxLines: number): string {
  const lines = text.trimEnd().split('\n');
  if (lines.length <= maxLines) return lines.join('\n');
  const hidden = lines.length - maxLines;
  return `${lines.slice(0, maxLines).join('\n')}\n${styles.gray(`... (+${hidden} more lines)`)}`;
}

/** 将工具返回值归一化为展示字符串。 */
function formatToolOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    return String(output);
  }
}

/** 提取可读异常描述。 */
function formatError(error: unknown): string {
  return error instanceof Error ? error.message : formatToolOutput(error);
}
