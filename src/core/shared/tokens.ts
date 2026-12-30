import type { TurnSnippet } from '../contract/index.ts';

/**
 * 轻量零依赖 Token 估算函数（兼顾 ASCII 代码与中文 CJK 字符）：
 * ASCII 按约 4 字符/token、非 ASCII 按约 1.5 字符/token 向上取整。
 */
export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

/** 按目标 Token 上限二分安全截断单段文本，保证结果估算值严格 `<= maxTokens`。 */
export function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return '';
  if (estimateTokenCount(text) <= maxTokens) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokenCount(text.slice(0, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low).trimEnd();
}

/**
 * 估算单条 `TurnSnippet` 实际会回传给模型的上下文 Token 占用：
 * 当 `preserveReasoning === false` 时忽略 assistant 中的 `reasoning` 分片，与实际发送口径严格一致。
 */
export function estimateTurnSnippetTokens(
  turn: TurnSnippet,
  preserveReasoning = true
): number {
  let total = 0;

  for (const msg of turn.assistantMessages) {
    total += estimateUnknownTokens(msg.content, preserveReasoning);
  }
  for (const res of turn.toolResults) {
    total += estimateUnknownTokens(res.output, true);
  }

  return total;
}

/** 递归估算消息内容或工具输出的 Token 数（可选跳过 assistant reasoning 分片）。 */
function estimateUnknownTokens(value: unknown, preserveReasoning: boolean): number {
  if (typeof value === 'string') return estimateTokenCount(value);
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) {
      if (
        !preserveReasoning &&
        item &&
        typeof item === 'object' &&
        (item as { type?: unknown }).type === 'reasoning'
      ) {
        continue;
      }
      sum += estimateUnknownTokens(item, preserveReasoning);
    }
    return sum;
  }
  if (value && typeof value === 'object') {
    try {
      return estimateTokenCount(JSON.stringify(value));
    } catch {
      return estimateTokenCount(String(value));
    }
  }
  return value === undefined || value === null ? 0 : estimateTokenCount(String(value));
}
