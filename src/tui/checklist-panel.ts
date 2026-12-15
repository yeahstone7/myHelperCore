import { Box, Spacer, Text, type Container, type TUI } from '@earendil-works/pi-tui';
import type { ChecklistCounts, ChecklistItem } from '../features/checklist/index.ts';
import { styles } from './theme.ts';
import type { ChecklistPanelOptions } from './type/tui.ts';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const DEFAULT_SPINNER_INTERVAL_MS = 100;

/**
 * Antigravity 风格的实时任务清单卡片组件：
 * - 无任务时完全折叠隐藏（零视觉噪音）；
 * - 有任务时固定悬浮于对话流下方，已完成项呈柔和暗灰勾选、进行中项高亮粗体配盲文动态旋转指示器、待办项呈空心圆；
 * - 仅在存在 `in_progress` 项时运行轻量动画定时器，全部完成后自动停表，零空转开销。
 */
export class ChecklistPanel {
  private readonly tui: TUI;
  private readonly slot: Container;
  private readonly spinnerIntervalMs: number;
  private cardText: Text | null = null;
  private items: ChecklistItem[] = [];
  private closed = false;
  private counts: ChecklistCounts = {
    total: 0,
    pending: 0,
    inProgress: 0,
    done: 0,
    skipped: 0,
    failed: 0,
  };
  private frameIndex = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** 绑定顶层 TUI 与卡片挂载槽位。 */
  constructor(options: ChecklistPanelOptions) {
    this.tui = options.tui;
    this.slot = options.slot;
    this.spinnerIntervalMs = options.spinnerIntervalMs ?? DEFAULT_SPINNER_INTERVAL_MS;
  }

  /** 使用最新清单与统计原地刷新卡片；传入空数组时自动收起隐藏并停止动画。 */
  update(items: readonly ChecklistItem[], counts: ChecklistCounts, closed = false): void {
    this.items = items.map((item) => ({ ...item }));
    this.counts = { ...counts };
    this.closed = closed;

    if (this.items.length === 0) {
      this.clear();
      return;
    }

    if (!this.cardText) {
      const box = new Box(2, 1, styles.cardBg);
      this.cardText = new Text('', 0, 0);
      box.addChild(this.cardText);
      this.slot.addChild(new Spacer(1));
      this.slot.addChild(box);
    }

    this.syncAnimationTimer();
    this.renderNow();
  }

  /** 清空并隐藏当前清单卡片，同时停止进行中动画定时器（用于 `/clear` 或重置会话）。 */
  clear(): void {
    this.stopTimer();
    this.items = [];
    this.closed = false;
    this.counts = { total: 0, pending: 0, inProgress: 0, done: 0, skipped: 0, failed: 0 };
    this.cardText = null;
    this.slot.clear();
    this.tui.requestRender();
  }

  /** 销毁组件并释放动画定时器（用于终端退出收尾）。 */
  dispose(): void {
    this.stopTimer();
  }

  /** 按是否存在 `in_progress` 条目自动启停盲文旋转动画定时器（本轮已闭环时立即停表）。 */
  private syncAnimationTimer(): void {
    const hasActive = !this.closed && this.counts.inProgress > 0;
    if (!hasActive || this.spinnerIntervalMs <= 0) {
      this.stopTimer();
      return;
    }
    if (this.timer) return;

    this.timer = setInterval(() => {
      this.frameIndex = (this.frameIndex + 1) % SPINNER_FRAMES.length;
      this.renderNow();
    }, this.spinnerIntervalMs);
    this.timer.unref?.();
  }

  /** 停止当前活跃的动画定时器。 */
  private stopTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** 将当前状态格式化为卡片文本并请求 pi-tui 局部差异重绘。 */
  private renderNow(): void {
    if (!this.cardText) return;
    const spinner = SPINNER_FRAMES[this.frameIndex]!;
    this.cardText.setText(formatChecklistCard(this.items, this.counts, spinner, this.closed));
    this.tui.requestRender();
  }
}

/** 将清单渲染为 Antigravity 风格卡片正文：已完成柔和弱化、进行中加粗高亮、待办静默呈现。 */
export function formatChecklistCard(
  items: readonly ChecklistItem[],
  counts: ChecklistCounts,
  spinnerFrame: string,
  closed = false
): string {
  const allDone = counts.total > 0 && counts.done === counts.total;
  const allResolved = counts.total > 0 && counts.pending === 0 && counts.inProgress === 0;
  let header: string;
  if (allDone) {
    header = `${styles.green('✓')} ${styles.dim('Checklist')} ${styles.gray(`· ${counts.done}/${counts.total} done`)}`;
  } else if (closed || allResolved) {
    header = `${styles.dim('Checklist')} ${styles.gray(`· ${counts.done}/${counts.total} · closed`)}`;
  } else {
    header = `${styles.dim('Checklist')} ${styles.gray(`· ${counts.done}/${counts.total}`)}`;
  }

  const rows = items.map((item) => formatChecklistRow(item, spinnerFrame));
  return [header, ...rows].join('\n');
}

/** 按条目状态渲染单行图标与标题层次。 */
function formatChecklistRow(item: ChecklistItem, spinnerFrame: string): string {
  switch (item.status) {
    case 'done':
      return `  ${styles.gray('✓')}  ${styles.gray(item.title)}`;
    case 'in_progress':
      return `  ${styles.boldCyan(spinnerFrame)}  ${styles.bold(item.title)}`;
    case 'skipped':
      return `  ${styles.gray('⊘')}  ${styles.gray(styles.strikethrough(item.title))}`;
    case 'failed':
      return `  ${styles.boldRed('✗')}  ${styles.red(item.title)}`;
    default:
      return `  ${styles.gray('○')}  ${styles.dim(item.title)}`;
  }
}
