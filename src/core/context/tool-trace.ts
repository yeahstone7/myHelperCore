import type {
  ContextCompactedEvent,
  ToolCompletedEvent,
  ToolTraceArchive,
  ToolTraceEntry,
  ToolTraceExploreRun,
  ToolTraceOpenNegative,
  ToolTracePair,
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
    const { closedPairs, openNegative } = scanToolTraceIntervals(this.currentEntries);
    const exploreRuns = detectToolTraceExploreRuns(this.currentEntries);

    return {
      current,
      archives,
      all,
      closedPairs,
      ...(openNegative ? { openNegative } : {}),
      exploreRuns,
    };
  }
}

/**
 * 在有序工具调用轨迹中扫描所有已闭合的“负向突变 → 正向突变” Pair：
 * - 正常态：`ok === true` 且 `reason` 为 `'explore'` 或 `'build'`；
 * - 异常态：`ok === false` 或 `reason === 'fix'`；
 * - 左边界规则：无论 `error` 还是 `fix`，均从负向突变当步开始（不删除前一步正常工作，`fix` 时通过 `precedingStep` 提供只读前文参考）；
 * - 右边界规则：异常态回到正常态时闭合，移除区间为 `[startStep, lastNegativeStep]`（不含正向恢复步 `positiveStep`）。
 */
export function detectClosedToolTracePairs(entries: readonly ToolTraceEntry[]): ToolTracePair[] {
  return scanToolTraceIntervals(entries).closedPairs;
}

/** 检测有序工具调用轨迹尾部是否存在尚未恢复正常态的未闭合负向排错区间（供全量压缩保护排错现场）。 */
export function detectOpenToolTraceNegative(
  entries: readonly ToolTraceEntry[]
): ToolTraceOpenNegative | undefined {
  return scanToolTraceIntervals(entries).openNegative;
}

/**
 * 扫描有序工具调用轨迹中所有连续纯成功 `explore` 探索区间：
 * - 只有当步全部工具调用均为 `ok === true && reason === 'explore'` 时才归入探索区间；
 * - 遇到任意 `build`、`fix` 或 `error` 步时闭合当前探索区间，记录该出口步编号与类型（出口步保留不删）；
 * - 若轨迹尾部仍停留在连续探索中，则产出 `nextStep === undefined` 的开放尾部探索区间（供 64K 硬上限检查）。
 */
export function detectToolTraceExploreRuns(
  entries: readonly ToolTraceEntry[]
): ToolTraceExploreRun[] {
  const byStep = new Map<number, ToolTraceEntry[]>();
  for (const entry of entries) {
    const bucket = byStep.get(entry.step) ?? [];
    bucket.push(entry);
    byStep.set(entry.step, bucket);
  }

  const sortedSteps = [...byStep.keys()].sort((a, b) => a - b);
  const runs: ToolTraceExploreRun[] = [];
  let active: { startStep: number; endStep: number; steps: Set<number> } | null = null;

  for (const step of sortedSteps) {
    const stepEntries = byStep.get(step)!;
    const stepClass = classifyStepForExploreRun(stepEntries);

    if (stepClass === 'explore') {
      if (active === null) {
        active = { startStep: step, endStep: step, steps: new Set([step]) };
      } else {
        active.endStep = step;
        active.steps.add(step);
      }
      continue;
    }

    if (active !== null && stepClass !== 'other') {
      const activeSteps = active.steps;
      runs.push({
        startStep: active.startStep,
        endStep: active.endStep,
        nextStep: step,
        nextTrigger: stepClass,
        entries: entries.filter((item) => activeSteps.has(item.step)).map((item) => ({ ...item })),
      });
      active = null;
    }
  }

  if (active !== null) {
    const activeSteps = active.steps;
    runs.push({
      startStep: active.startStep,
      endStep: active.endStep,
      entries: entries.filter((item) => activeSteps.has(item.step)).map((item) => ({ ...item })),
    });
  }

  return runs;
}

/** 按单轮内全部工具记录综合判定该步在 Explore 区间切分中的状态类别。 */
function classifyStepForExploreRun(
  stepEntries: readonly ToolTraceEntry[]
): 'explore' | 'build' | 'fix' | 'error' | 'other' {
  if (stepEntries.some((entry) => !entry.ok)) return 'error';
  if (stepEntries.some((entry) => entry.reason === 'fix')) return 'fix';
  if (stepEntries.every((entry) => entry.reason === 'explore')) return 'explore';
  if (stepEntries.some((entry) => entry.reason === 'build')) return 'build';
  return 'other';
}

/** 单次线性扫描轨迹，同时提取所有已闭合突变 Pair 与尾部尚未闭合的负向排错区间。 */
function scanToolTraceIntervals(entries: readonly ToolTraceEntry[]): {
  closedPairs: ToolTracePair[];
  openNegative?: ToolTraceOpenNegative;
} {
  const closedPairs: ToolTracePair[] = [];
  let lastPositiveEntry: ToolTraceEntry | null = null;
  let openNegative: {
    startStep: number;
    negativeStep: number;
    negativeTrigger: 'error' | 'fix';
    precedingStep?: number;
    lastNegativeStep: number;
  } | null = null;

  for (const entry of entries) {
    if (isNegativeTraceEntry(entry)) {
      if (openNegative === null) {
        const isError = !entry.ok;
        openNegative = {
          startStep: entry.step,
          negativeStep: entry.step,
          negativeTrigger: isError ? 'error' : 'fix',
          ...(!isError && lastPositiveEntry !== null ? { precedingStep: lastPositiveEntry.step } : {}),
          lastNegativeStep: entry.step,
        };
      } else {
        openNegative.lastNegativeStep = entry.step;
      }
      continue;
    }

    if (!isPositiveTraceEntry(entry)) continue;

    if (
      openNegative !== null &&
      openNegative.startStep <= openNegative.lastNegativeStep &&
      openNegative.lastNegativeStep < entry.step
    ) {
      const startStep = openNegative.startStep;
      const endStep = openNegative.lastNegativeStep;
      const pairEntries = entries
        .filter((item) => item.step >= startStep && item.step <= endStep)
        .map((item) => ({ ...item }));
      closedPairs.push({
        startStep,
        endStep,
        negativeStep: openNegative.negativeStep,
        negativeTrigger: openNegative.negativeTrigger,
        ...(openNegative.precedingStep !== undefined
          ? { precedingStep: openNegative.precedingStep }
          : {}),
        positiveStep: entry.step,
        entries: pairEntries,
      });
      openNegative = null;
    }

    lastPositiveEntry = entry;
  }

  return {
    closedPairs,
    ...(openNegative
      ? {
          openNegative: {
            startStep: openNegative.startStep,
            negativeTrigger: openNegative.negativeTrigger,
            lastNegativeStep: openNegative.lastNegativeStep,
          },
        }
      : {}),
  };
}

/** 判断轨迹条目是否属于异常态（工具报错或模型自评为 fix）。 */
function isNegativeTraceEntry(entry: ToolTraceEntry): boolean {
  return !entry.ok || entry.reason === 'fix';
}

/** 判断轨迹条目是否属于正常态（执行成功且模型自评为 explore 或 build）。 */
function isPositiveTraceEntry(entry: ToolTraceEntry): boolean {
  return entry.ok && (entry.reason === 'explore' || entry.reason === 'build');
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
