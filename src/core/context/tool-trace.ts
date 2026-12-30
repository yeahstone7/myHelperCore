import type {
  ContextCompactedEvent,
  ToolCompletedEvent,
  ToolTraceArchive,
  ToolTraceEntry,
  ToolTraceSnapshot,
} from '../contract/index.ts';

const TURN_SNIPPET_PREFIX = 'turn:';

/**
 * 上下文层独立的工具轨迹数据结构（`toolTrace`）：
 * 聚焦记录每次工具调用的 `reason` 评价与执行错误信号，按推理轮次支持原子提交与中断回滚，
 * 并在上下文压缩折叠旧轮次前自动将对应轨迹归档保存，确保压缩后仍可完整回溯。
 */
export class ToolTrace {
  /** 当前尚未被压缩折叠的活跃窗口已提交轨迹条目。 */
  private currentEntries: ToolTraceEntry[] = [];
  /** 按轮次暂存步内已落定但尚未封箱的轨迹条目，便于步内可读且异常/急停时可原子回滚。 */
  private readonly pendingByStep = new Map<number, ToolTraceEntry[]>();
  /** 历次上下文压缩前自动归档的历史轨迹快照列表。 */
  private readonly archiveList: ToolTraceArchive[] = [];

  /** 从 `tool.completed` 事件提取轻量化轨迹条目并暂存到对应轮次。 */
  recordToolCompleted(event: ToolCompletedEvent): ToolTraceEntry {
    const { record } = event.payload;
    const entry: ToolTraceEntry = {
      step: event.step,
      toolCallId: record.resultPart.toolCallId,
      toolName: record.toolName,
      ...(record.reason ? { reason: record.reason } : {}),
      ok: record.ok,
      ...(record.error !== undefined ? { error: record.error } : {}),
      durationMs: record.durationMs,
      timestamp: event.timestamp,
    };

    const bucket = this.pendingByStep.get(event.step) ?? [];
    bucket.push(entry);
    this.pendingByStep.set(event.step, bucket);
    return entry;
  }

  /** 在 `model.step.completed` 封箱时将本轮暂存轨迹正式提交到当前活跃窗口。 */
  commitStep(step: number): void {
    const entries = this.pendingByStep.get(step);
    if (!entries) return;

    this.pendingByStep.delete(step);
    this.currentEntries.push(...entries);
  }

  /** 在步内急停或异常退出时原子丢弃未封箱轮次的残余轨迹，保持与 TurnSnippet 严格一致。 */
  rollbackStep(step: number): void {
    this.pendingByStep.delete(step);
  }

  /**
   * 响应 `context.compacted`：按被折叠的 `turn:<step>` 列表将压缩前的轨迹条目独立归档，
   * 仅从当前活跃窗口移出已折叠轮次，保留归档快照与任何未折叠轮次的活跃轨迹。
   */
  archiveCompacted(event: ContextCompactedEvent): ToolTraceArchive | null {
    const { summaryId, reason, strategy, removedSnippetIds } = event.payload;
    const removedSteps = parseTurnSnippetSteps(removedSnippetIds);
    if (removedSteps.size === 0) return null;

    const compactedEntries: ToolTraceEntry[] = [];
    const remainingEntries: ToolTraceEntry[] = [];
    for (const entry of this.currentEntries) {
      if (removedSteps.has(entry.step)) {
        compactedEntries.push(entry);
      } else {
        remainingEntries.push(entry);
      }
    }

    // 兜底收纳尚未显式 commit 但所属轮次已被折叠的条目，避免遗漏
    for (const step of [...this.pendingByStep.keys()].sort((a, b) => a - b)) {
      if (!removedSteps.has(step)) continue;
      const pending = this.pendingByStep.get(step);
      this.pendingByStep.delete(step);
      if (pending) compactedEntries.push(...pending);
    }

    this.currentEntries = remainingEntries;
    if (compactedEntries.length === 0) return null;

    const archive: ToolTraceArchive = {
      summaryId,
      reason,
      strategy,
      removedSnippetIds: [...removedSnippetIds],
      compactedAt: event.timestamp,
      entries: compactedEntries,
    };
    this.archiveList.push(archive);
    return archive;
  }

  /** 生成不可变只读快照，供消费者（展示/分析）与压缩前检查安全读取而不暴露内部可变数组。 */
  snapshot(): ToolTraceSnapshot {
    const pendingEntries: ToolTraceEntry[] = [];
    for (const step of [...this.pendingByStep.keys()].sort((a, b) => a - b)) {
      const bucket = this.pendingByStep.get(step);
      if (bucket) {
        for (const entry of bucket) pendingEntries.push({ ...entry });
      }
    }

    const current: ToolTraceEntry[] = [
      ...this.currentEntries.map((entry) => ({ ...entry })),
      ...pendingEntries,
    ];
    const archives: ToolTraceArchive[] = this.archiveList.map((archive) => ({
      ...archive,
      removedSnippetIds: [...archive.removedSnippetIds],
      entries: archive.entries.map((entry) => ({ ...entry })),
    }));
    const all: ToolTraceEntry[] = [
      ...archives.flatMap((archive) => archive.entries),
      ...current,
    ];

    return { current, archives, all };
  }
}

/** 从被折叠的 Snippet ID 列表中解析出全部 `turn:<step>` 对应的轮次编号集合。 */
function parseTurnSnippetSteps(snippetIds: readonly string[]): Set<number> {
  const steps = new Set<number>();
  for (const id of snippetIds) {
    if (!id.startsWith(TURN_SNIPPET_PREFIX)) continue;
    const step = Number(id.slice(TURN_SNIPPET_PREFIX.length));
    if (Number.isInteger(step) && step >= 0) {
      steps.add(step);
    }
  }
  return steps;
}
