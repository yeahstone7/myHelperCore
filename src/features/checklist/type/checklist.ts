import type { AgentFeature } from '../../../core/contract/index.ts';

/** 单个任务项的执行状态枚举。 */
export type ChecklistStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

/** 清单中的单条计划项。 */
export interface ChecklistItem {
  /** 简短祈使句标题（建议 2~6 个词）。 */
  title: string;
  status: ChecklistStatus;
}

/** 按状态汇总的清单计数，供工具极简回执与 UI 进度展示复用。 */
export interface ChecklistCounts {
  total: number;
  pending: number;
  inProgress: number;
  done: number;
  skipped: number;
  failed: number;
}

/** 清单发生更新时推送给外层 UI（如 pi-tui）的结构化事件载荷。 */
export interface ChecklistChangeEvent {
  items: readonly ChecklistItem[];
  counts: ChecklistCounts;
  /** 本轮大循环是否已结束闭环（为 true 时 UI 应展示收口态并停止进行中动画）。 */
  closed: boolean;
}

/** createChecklistFeature 的可选配置。 */
export interface ChecklistFeatureOptions {
  /** 可选：清单每次更新时的结构化回调，供 TUI/CLI 实时渲染进度卡片（免反解析 XML）。 */
  onChange?: (event: ChecklistChangeEvent) => void;
  /** 可选：将最新清单 Markdown 快照同步落盘到本地文件路径（默认仅随事件流落盘到 JSONL）。 */
  persistPath?: string;
  /** 单次清单允许的最大条目数，默认 12。 */
  maxItems?: number;
}

/** 带实时状态读取能力的 ChecklistFeature 句柄。 */
export interface ChecklistFeatureHandle extends AgentFeature {
  /** 返回当前最新计划清单的只读浅拷贝快照。 */
  getItems(): readonly ChecklistItem[];
}
