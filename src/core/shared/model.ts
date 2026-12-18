import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

// 优先读取环境变量与当前工作区 .env，未设置时兜底读取 myHelperCore 仓库根目录的 .env（方便 Toad 跨项目拉起）
const REPO_ENV_PATH = fileURLToPath(new URL('../../../.env', import.meta.url));
dotenv.config({ quiet: true });
dotenv.config({ path: REPO_ENV_PATH, quiet: true });

// 模型服务配置：优先读取 .env / 环境变量，未设置时回退到本地 oMLX 默认值
export const OMLX_BASE_URL =
  process.env.OMLX_BASE_URL ?? 'http://127.0.0.1:8000/v1';
export const OMLX_MODEL =
  process.env.OMLX_MODEL ?? 'Qwen4-35B-A3B-oQ4e-mtp';
export const OMLX_REASONING_EFFORT =
  process.env.OMLX_REASONING_EFFORT ?? 'xhigh';
/** 默认上下文窗口大小（Token 数），可通过 OMLX_CONTEXT_WINDOW 环境变量覆盖。 */
export const OMLX_CONTEXT_WINDOW = parsePositiveInt(process.env.OMLX_CONTEXT_WINDOW, 131_072);
/** 自动上下文压缩预留空间（Token 数），当输入达到 contextWindow - reserveTokens 时触发。 */
export const OMLX_COMPACT_RESERVE_TOKENS = parsePositiveInt(
  process.env.OMLX_COMPACT_RESERVE_TOKENS,
  16_384
);
/** 可选：单步最大输出 Token 上限（含推理 Token），通过 OMLX_MAX_OUTPUT_TOKENS 环境变量配置。 */
export const OMLX_MAX_OUTPUT_TOKENS = parseOptionalPositiveInt(
  process.env.OMLX_MAX_OUTPUT_TOKENS
);
/** 可选：单步思考链路 Token 预算上限（如 12288），通过 OMLX_THINKING_BUDGET 环境变量配置。 */
export const OMLX_THINKING_BUDGET = parseOptionalPositiveInt(
  process.env.OMLX_THINKING_BUDGET
);

const MIN_ANSWER_ROOM_TOKENS = 4096;

/** 解析环境变量中的正整数配置，缺失或非法时回退默认值。 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** 解析可选的正整数环境变量，未配置或非法时返回 undefined。 */
function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** 对齐 pi 的预算保护：当配置了 max_tokens 时确保思考预算为其留出足够的正文与工具调用空间。 */
export function clampThinkingBudget(budget: number, maxTokens?: number): number {
  if (maxTokens === undefined || !Number.isFinite(maxTokens) || maxTokens <= 1) {
    return budget;
  }
  if (budget < maxTokens) return budget;
  const answerRoom = Math.min(MIN_ANSWER_ROOM_TOKENS, Math.floor(maxTokens / 2));
  return Math.max(1, maxTokens - answerRoom);
}

/** OpenAI 兼容模型客户端（默认连接 .env 中的 oMLX 服务），并注入推理强度与可选思考预算。 */
export const omlx = createOpenAICompatible({
  name: 'omlx',
  baseURL: OMLX_BASE_URL,
  apiKey: process.env.OMLX_API_KEY,
  includeUsage: true,
  /** 透传请求体并补齐默认 reasoning_effort 与受 max_tokens 约束的 thinking_budget。 */
  transformRequestBody: (args) => {
    const rawBudget =
      typeof args.thinking_budget === 'number' ? args.thinking_budget : OMLX_THINKING_BUDGET;
    const rawMaxTokens =
      typeof args.max_tokens === 'number'
        ? args.max_tokens
        : typeof args.max_completion_tokens === 'number'
          ? args.max_completion_tokens
          : undefined;
    const thinkingBudget =
      rawBudget !== undefined ? clampThinkingBudget(rawBudget, rawMaxTokens) : undefined;

    return {
      ...args,
      reasoning_effort: args.reasoning_effort ?? OMLX_REASONING_EFFORT,
      ...(thinkingBudget !== undefined ? { thinking_budget: thinkingBudget } : {}),
    };
  },
});

/** 默认对话模型实例，供 QuickJS Agent 与对照组共同调用。 */
export const localModel = omlx.chatModel(OMLX_MODEL);
