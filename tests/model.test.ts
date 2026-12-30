import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { LanguageModel } from 'ai';
import { createAgentSession } from '../src/session/index.ts';
import type {
  ModelCallOptions,
  ModelProviderOptions,
} from '../src/core/contract/index.ts';
import { stripReasoningPartsFromMessages } from '../src/core/producer/agent-loop.ts';
import {
  applyParallelToolCallsToBody,
  BaseModel,
  BaseProvider,
  buildCloudProviderOptions,
  CloudModel,
  CloudProvider,
  DEFAULT_MODEL_REF,
  DEFAULT_REASONING_EFFORT,
  defaultModel,
  loadModelsUserConfigSync,
  LocalModel,
  localModel,
  LocalProvider,
  ModelRegistry,
  ModelsDevCatalog,
  normalizeReasoningEffort,
  OllamaProvider,
  OmlxProvider,
  OpenAICompatibleLocalProvider,
  parseModelRef,
  stripAssistantReasoningFromBody,
} from '../src/models/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** 构造可供单测注入的最小 `BaseModel` 子类，用于验证会话层与生产层的纯依赖注入。 */
class MockBaseModel extends BaseModel {
  private readonly mockLanguageModel: LanguageModel;
  private readonly customProviderOptions?: ModelProviderOptions;

  /** 初始化测试用模拟模型，绑定自定义窗口与底层桩实例。 */
  constructor(
    id: string,
    mockLanguageModel: LanguageModel,
    options: {
      providerId?: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      defaultCallOptions?: ModelCallOptions;
      providerOptions?: ModelProviderOptions;
    } = {}
  ) {
    super({
      id,
      providerId: options.providerId ?? 'mock-provider',
      name: `Mock ${id}`,
      deployment: 'local',
      protocol: 'openai-compatible',
      limits: {
        contextWindow: options.contextWindow ?? 32_768,
        ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
      },
      capabilities: {
        reasoning: true,
        reasoningEfforts: ['low', 'high', 'max'],
        toolCall: true,
        structuredOutput: true,
        promptCache: true,
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      defaultCallOptions: options.defaultCallOptions,
    });
    this.mockLanguageModel = mockLanguageModel;
    this.customProviderOptions = options.providerOptions;
  }

  /** 返回注入的桩 `LanguageModel`。 */
  protected createLanguageModel(): LanguageModel {
    return this.mockLanguageModel;
  }

  /** 返回可选的测试用 `providerOptions`。 */
  protected override buildProviderOptions(): ModelProviderOptions | undefined {
    return this.customProviderOptions;
  }

  /** 复制生成应用新调用参数的不可变模型视图。 */
  protected cloneWithOptions(nextDefaultCallOptions: ModelCallOptions): MockBaseModel {
    return new MockBaseModel(this.id, this.mockLanguageModel, {
      providerId: this.providerId,
      contextWindow: this.limits.contextWindow,
      maxOutputTokens: this.limits.maxOutputTokens,
      defaultCallOptions: nextDefaultCallOptions,
      providerOptions: this.customProviderOptions,
    });
  }
}

/** 构造返回单段文本的最小 ReadableStream 响应。 */
function makeSimpleStream(text: string): DoStreamResult {
  const parts: StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 4, text: 4, reasoning: 0 },
      },
    },
  ];
  return {
    stream: new ReadableStream<StreamPart>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

test('default model resolves to Kimi Code k3.2-flash with high reasoning effort, 1M context, and reasoning pruning', () => {
  assert.equal(DEFAULT_MODEL_REF, 'kimi-code-plan-cn/k3.2-flash');
  assert.equal(DEFAULT_REASONING_EFFORT, 'high');
  assert.equal(defaultModel.fullId, 'kimi-code-plan-cn/k3.2-flash');
  assert.equal(defaultModel.deployment, 'cloud');
  assert.equal(defaultModel.protocol, 'openai-compatible');
  assert.equal(defaultModel.defaultCallOptions.reasoningEffort, 'high');
  assert.equal(defaultModel.defaultCallOptions.preserveReasoning, false);
  assert.equal(defaultModel.defaultCallOptions.parallelToolCalls, false);
  assert.equal(defaultModel.toExecutionConfig().preserveReasoning, false);
  assert.equal(defaultModel.limits.contextWindow, 1_048_576);
  assert.deepEqual(defaultModel.capabilities.reasoningEfforts, ['low', 'high', 'max']);
  assert.equal(defaultModel.capabilities.interleavedReasoningField, 'reasoning_content');
  assert.ok(defaultModel instanceof BaseModel);
  assert.ok(defaultModel instanceof CloudModel);
  assert.equal(defaultModel.getLanguageModel(), localModel);
});

test('ModelsDevCatalog fetches remote JSON, persists disk cache, respects TTL, handles 304, and falls back offline', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, 'models-dev.json');

  let fetchCalls = 0;
  const remotePayload = {
    'kimi-code-plan-cn': {
      id: 'kimi-code-plan-cn',
      name: 'Kimi For Coding (CN)',
      env: ['KIMI_API_KEY'],
      npm: '@ai-sdk/openai-compatible',
      api: 'https://api.kimi.com/coding/v1',
      models: {
        'k3.2-flash': {
          id: 'k3.2-flash',
          name: 'Kimi K3.2 Flash Live',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
          tool_call: true,
          limit: { context: 1_048_576, output: 1_048_576 },
        },
      },
    },
    'brand-new-cloud': {
      id: 'brand-new-cloud',
      name: 'Brand New Cloud',
      env: ['BRAND_NEW_KEY'],
      npm: '@ai-sdk/openai-compatible',
      api: 'https://api.brandnew.example/v1',
      models: {
        'neo-1': {
          id: 'neo-1',
          name: 'Neo 1',
          reasoning: false,
          tool_call: true,
          limit: { context: 256_000, output: 32_000 },
        },
      },
    },
  };

  let mode: 'ok' | '304' | 'fail' = 'ok';
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    if (mode === 'fail') throw new Error('network unreachable');
    if (mode === '304') {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('If-None-Match'), '"v1"');
      return new Response(null, { status: 304 });
    }
    return new Response(JSON.stringify(remotePayload), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"v1"' },
    });
  }) as typeof fetch;

  const catalog = new ModelsDevCatalog({
    endpoint: 'https://models.dev/api.json',
    cachePath,
    ttlMs: 60_000,
    fetchImpl,
  });

  // 1. 首次拉取命中远端并写盘
  const data1 = await catalog.load();
  assert.equal(fetchCalls, 1);
  assert.equal(data1['brand-new-cloud']?.models?.['neo-1']?.name, 'Neo 1');
  const rawDisk = JSON.parse(await readFile(cachePath, 'utf8'));
  assert.equal(rawDisk.etag, '"v1"');

  // 2. TTL 内再次加载不触发网络请求
  const data2 = await catalog.load();
  assert.equal(fetchCalls, 1);
  assert.equal(data2['kimi-code-plan-cn']?.models?.['k3.2-flash']?.name, 'Kimi K3.2 Flash Live');

  // 3. 强制刷新走 ETag 304 复用数据
  mode = '304';
  const data3 = await catalog.refresh();
  assert.equal(fetchCalls, 2);
  assert.equal(data3['brand-new-cloud']?.models?.['neo-1']?.limit?.context, 256_000);

  // 4. 远端异常时降级至已有缓存而非崩溃
  mode = 'fail';
  const data4 = await catalog.refresh();
  assert.equal(fetchCalls, 3);
  assert.equal(data4['brand-new-cloud']?.id, 'brand-new-cloud');

  // 5. 全新冷启动离线无缓存时安全回退内置兜底快照
  const coldOffline = new ModelsDevCatalog({
    fetchImpl: (async () => {
      throw new Error('offline');
    }) as typeof fetch,
  });
  const fallback = await coldOffline.load();
  assert.equal(fallback['kimi-code-plan-cn']?.models?.['k3.2-flash']?.limit?.context, 1_048_576);
});

test('CloudProvider resolves live catalog models, normalizes reasoning effort, and builds native providerOptions', async () => {
  const catalog = new ModelsDevCatalog({
    fetchImpl: (async () => {
      throw new Error('use fallback');
    }) as typeof fetch,
  });

  const kimiProvider = new CloudProvider({
    providerId: 'kimi-code-plan-cn',
    catalog,
    env: { KIMI_API_KEY: 'test-kimi-key' },
    defaultCallOptions: { reasoningEffort: 'high' },
  });

  assert.ok(kimiProvider instanceof BaseProvider);
  assert.equal(kimiProvider.isConfigured(), true);
  assert.equal(kimiProvider.baseURL, 'https://api.kimi.com/coding/v1');

  const model = await kimiProvider.getModel('k3.2-flash');
  assert.equal(model.fullId, 'kimi-code-plan-cn/k3.2-flash');
  assert.equal(model.defaultCallOptions.reasoningEffort, 'high');

  // 不可变 withOptions 产生新视图而不修改原实例
  const maxView = model.withOptions({ reasoningEffort: 'max', maxOutputTokens: 8192 });
  assert.equal(model.defaultCallOptions.reasoningEffort, 'high');
  assert.equal(maxView.defaultCallOptions.reasoningEffort, 'max');
  assert.equal(maxView.getMaxOutputTokens(), 8192);

  // 跨厂商思考强度档位归一化验证
  assert.equal(normalizeReasoningEffort('high', ['low', 'high', 'max']), 'high');
  assert.equal(normalizeReasoningEffort('medium', ['low', 'high', 'max']), 'high');
  assert.equal(normalizeReasoningEffort('xhigh', ['low', 'high', 'max']), 'max');
  assert.equal(normalizeReasoningEffort('none', ['low', 'high', 'max']), undefined);

  // 原生协议 providerOptions 映射验证（OpenAI / Anthropic / Google）
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'openai', protocol: 'openai', supportsReasoning: true },
      { reasoningEffort: 'xhigh' }
    ),
    { openai: { reasoningEffort: 'high' } }
  );
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'anthropic', protocol: 'anthropic', supportsReasoning: true },
      { reasoningEffort: 'high' }
    ),
    { anthropic: { thinking: { type: 'enabled', budgetTokens: 20_480 } } }
  );
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'google', protocol: 'google', supportsReasoning: true },
      { thinkingBudget: 8192 }
    ),
    { google: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: true } } }
  );

  // 关闭并发工具调用在 OpenAI / Anthropic 上均生效（即使模型不支持思考或未传 reasoningEffort）
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'openai', protocol: 'openai', supportsReasoning: true },
      { reasoningEffort: 'high', parallelToolCalls: false }
    ),
    { openai: { reasoningEffort: 'high', parallelToolCalls: false } }
  );
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'openai', protocol: 'openai', supportsReasoning: false },
      { parallelToolCalls: false }
    ),
    { openai: { parallelToolCalls: false } }
  );
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'anthropic', protocol: 'anthropic', supportsReasoning: true },
      { reasoningEffort: 'high', parallelToolCalls: false }
    ),
    { anthropic: { thinking: { type: 'enabled', budgetTokens: 20_480 }, disableParallelToolUse: true } }
  );
  assert.deepEqual(
    buildCloudProviderOptions(
      { providerId: 'anthropic', protocol: 'anthropic', supportsReasoning: false },
      { parallelToolCalls: false }
    ),
    { anthropic: { disableParallelToolUse: true } }
  );
});

test('Local providers (OmlxProvider, OllamaProvider, OpenAICompatibleLocalProvider) discover live models and handle offline gracefully', async () => {
  // 1. OmlxProvider 实时发现 /v1/models 与健康探测
  const omlx = new OmlxProvider({
    id: 'omlx-studio',
    name: 'Studio oMLX',
    baseURL: 'http://127.0.0.1:18000/v1',
    defaultReasoningEffort: 'xhigh',
    defaultThinkingBudget: 12_288,
    fetchImpl: (async (url: string | URL | Request) => {
      assert.equal(String(url), 'http://127.0.0.1:18000/v1/models');
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'Qwen4-35B-A3B-oQ4e-mtp',
              display_name: 'Qwen4 35B oQ4e',
              context_length: 262_144,
              supports_reasoning: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
  });

  assert.ok(omlx instanceof BaseProvider);
  assert.ok(omlx instanceof LocalProvider);
  const omlxHealth = await omlx.checkHealth();
  assert.equal(omlxHealth.ok, true);
  assert.equal(omlxHealth.modelCount, 1);

  const omlxModels = await omlx.listModels();
  assert.equal(omlxModels.length, 1);
  assert.ok(omlxModels[0] instanceof LocalModel);
  assert.equal(omlxModels[0]!.fullId, 'omlx-studio/Qwen4-35B-A3B-oQ4e-mtp');
  assert.equal(omlxModels[0]!.limits.contextWindow, 262_144);
  assert.equal(omlxModels[0]!.defaultCallOptions.reasoningEffort, 'xhigh');
  assert.equal(omlxModels[0]!.defaultCallOptions.thinkingBudget, 12_288);

  // 2. OllamaProvider 通过 /api/tags + /api/show 读取真实 context_length 与能力
  const ollama = new OllamaProvider({
    baseURL: 'http://127.0.0.1:11434/v1',
    fetchImpl: (async (url: string | URL | Request) => {
      const target = String(url);
      if (target === 'http://127.0.0.1:11434/api/tags') {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'qwen3:32b',
                details: { family: 'qwen3', parameter_size: '32B' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (target === 'http://127.0.0.1:11434/api/show') {
        return new Response(
          JSON.stringify({
            model_info: { 'qwen3.context_length': 40_960 },
            capabilities: ['completion', 'tools', 'thinking'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected Ollama URL: ${target}`);
    }) as typeof fetch,
  });

  const ollamaModels = await ollama.listModels();
  assert.equal(ollamaModels.length, 1);
  assert.equal(ollamaModels[0]!.fullId, 'ollama/qwen3:32b');
  assert.equal(ollamaModels[0]!.limits.contextWindow, 40_960);
  assert.equal(ollamaModels[0]!.capabilities.reasoning, true);
  assert.equal(ollamaModels[0]!.capabilities.toolCall, true);

  // 3. 通用本地 OpenAI 兼容服务离线时优雅降级到 staticModels 且 checkHealth 返回 ok=false
  const offlineLocal = new OpenAICompatibleLocalProvider({
    id: 'vllm-box',
    name: 'Local vLLM',
    baseURL: 'http://127.0.0.1:9999/v1',
    staticModels: ['deepseek-r1-distill'],
    fetchImpl: (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch,
  });

  const health = await offlineLocal.checkHealth();
  assert.equal(health.ok, false);
  const fallbackModels = await offlineLocal.listModels();
  assert.deepEqual(
    fallbackModels.map((m) => m.fullId),
    ['vllm-box/deepseek-r1-distill']
  );
});

test('ModelRegistry supports aliases, multi-slash refs, dynamic catalog hydration, and ~/.myhelper/models.json overrides', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-modelcfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const configPath = path.join(dir, 'models.json');
  await writeFile(
    configPath,
    JSON.stringify({
      defaultModel: 'kimi-code-plan-cn/k3.2-flash',
      defaultReasoningEffort: 'high',
      aliases: { studio: 'omlx-studio' },
      cloudProviders: {
        'kimi-code-plan-cn': {
          defaultCallOptions: { reasoningEffort: 'high' },
        },
      },
      localProviders: [
        {
          id: 'omlx-studio',
          name: 'Studio oMLX',
          kind: 'omlx',
          baseURL: 'http://127.0.0.1:1',
          defaultContextWindow: 131_072,
          staticModels: ['Qwen4-35B-A3B-oQ4e-mtp'],
        },
      ],
    }),
    'utf8'
  );

  const userConfig = loadModelsUserConfigSync(configPath);
  const catalog = new ModelsDevCatalog({
    fetchImpl: (async () => {
      throw new Error('offline');
    }) as typeof fetch,
  });

  const registry = new ModelRegistry({
    catalog,
    env: { KIMI_API_KEY: 'demo-kimi-key', OPENROUTER_API_KEY: 'demo-or-key' },
    userConfig,
  });

  // 解析短别名与多层斜杠模型引用
  assert.deepEqual(parseModelRef('openrouter/anthropic/claude-sonnet-4-6'), {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-sonnet-4-6',
  });

  const kimiViaAlias = await registry.resolveModel('kimi-code/k3.2-flash');
  assert.equal(kimiViaAlias.fullId, 'kimi-code-plan-cn/k3.2-flash');
  assert.equal(kimiViaAlias.defaultCallOptions.reasoningEffort, 'high');

  const studioViaAlias = await registry.resolveModel('studio/Qwen4-35B-A3B-oQ4e-mtp');
  assert.equal(studioViaAlias.fullId, 'omlx-studio/Qwen4-35B-A3B-oQ4e-mtp');
  assert.equal(studioViaAlias.deployment, 'local');

  const openRouterModel = await registry.resolveModel('openrouter/anthropic/claude-sonnet-4-6');
  assert.equal(openRouterModel.fullId, 'openrouter/anthropic/claude-sonnet-4-6');

  const configuredProviders = registry.listProviders({ configuredOnly: true }).map((p) => p.id);
  assert.ok(configuredProviders.includes('kimi-code-plan-cn'));
  assert.ok(configuredProviders.includes('omlx-studio'));
  assert.ok(configuredProviders.includes('openrouter'));
  assert.ok(!configuredProviders.includes('anthropic'));
});

test('createAgentSession injects BaseModel directly without relying on global singleton', async (t) => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'myhelper-model-di-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let capturedProviderOptions: unknown;
  const stubLanguageModel = {
    specificationVersion: 'v3',
    provider: 'mock-provider',
    modelId: 'custom-flash',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unexpected doGenerate');
    },
    async doStream(options: { providerOptions?: unknown }) {
      capturedProviderOptions = options.providerOptions;
      return makeSimpleStream('Injected OK');
    },
  } as unknown as LanguageModel;

  const customModel = new MockBaseModel('custom-flash', stubLanguageModel, {
    providerId: 'custom-cloud',
    contextWindow: 65_536,
    defaultCallOptions: { reasoningEffort: 'high' },
    providerOptions: { openai: { reasoningEffort: 'high' } },
  });

  const session = await createAgentSession({ cwd, model: customModel });
  try {
    assert.equal(session.model?.fullId, 'custom-cloud/custom-flash');
    assert.equal(session.model?.limits.contextWindow, 65_536);

    const started = session.bus.getHistory().find((e) => e.type === 'session.started');
    assert.equal(started?.type, 'session.started');
    assert.equal(started.payload.model, 'custom-cloud/custom-flash');

    const result = await session.send({ prompt: 'hello' });
    assert.equal(result.model, 'custom-cloud/custom-flash');
    assert.equal(result.finalText, 'Injected OK');
    assert.deepEqual(capturedProviderOptions, { openai: { reasoningEffort: 'high' } });
  } finally {
    await session.close();
  }
});

test('preserveReasoning pruning applies by default only to Kimi K3.2 Flash and uses Vercel AI SDK pruneMessages', async () => {
  // 1. Kimi K3.2 Flash 默认关闭思考回传，显式覆盖可重新开启
  assert.equal(defaultModel.toExecutionConfig().preserveReasoning, false);
  assert.equal(defaultModel.toExecutionConfig({ preserveReasoning: true }).preserveReasoning, true);

  // 2. 其他模型（如 k3.1-pro / anthropic / 本地 oMLX）保持默认回传（preserveReasoning=true）
  const catalog = new ModelsDevCatalog({
    fetchImpl: (async () => {
      throw new Error('offline');
    }) as typeof fetch,
  });
  const registry = new ModelRegistry({ catalog, env: { KIMI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test' } });
  registry.registerProvider(new OmlxProvider({ baseURL: 'http://127.0.0.1:1', staticModels: ['qwen4'] }));

  const k31Pro = await registry.resolveModel('kimi-code-plan-cn/k3.1-pro');
  const k32Global = await registry.resolveModel('kimi-code-plan-global/k3.2-flash');
  const claude = await registry.resolveModel('anthropic/claude-sonnet-4-6');
  const localOmlx = await registry.resolveModel('omlx/qwen4');
  assert.equal(k31Pro.toExecutionConfig().preserveReasoning, true);
  assert.equal(k32Global.toExecutionConfig().preserveReasoning, false);
  assert.equal(claude.toExecutionConfig().preserveReasoning, true);
  assert.equal(localOmlx.toExecutionConfig().preserveReasoning, true);

  // 3. 协议层与 Vercel AI SDK pruneMessages 剥离行为验证（不修改原始上下文）
  const wireBody = {
    model: 'k3.2-flash',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'internal chain of thought',
        tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'run_js', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc1', content: 'ok' },
    ],
  };
  const strippedBody = stripAssistantReasoningFromBody(wireBody);
  const assistantWire = (strippedBody.messages as Array<Record<string, unknown>>)[1]!;
  assert.equal('reasoning_content' in assistantWire, false);
  assert.equal((wireBody.messages[1] as Record<string, unknown>).reasoning_content, 'internal chain of thought');

  const sdkMessages = [
    { role: 'user' as const, content: 'hi' },
    {
      role: 'assistant' as const,
      content: [
        { type: 'reasoning' as const, text: 'secret thought' },
        { type: 'text' as const, text: 'visible answer' },
      ],
    },
  ];
  const strippedSdk = stripReasoningPartsFromMessages(sdkMessages);
  const assistantSdk = strippedSdk[1]!;
  assert.ok(Array.isArray(assistantSdk.content));
  assert.deepEqual(assistantSdk.content, [{ type: 'text', text: 'visible answer' }]);
  assert.equal((sdkMessages[1]!.content as unknown[]).length, 2);
});

test('parallelToolCalls=false injects parallel_tool_calls:false only when tools are present on OpenAI-compatible wire requests', async (t) => {
  // 1. 纯函数边界：仅在 parallelToolCalls=false 且 tools 非空时注入，不篡改入参且不污染无工具请求
  const withTools = { model: 'qwen', tools: [{ type: 'function', function: { name: 'run_js' } }] };
  const injected = applyParallelToolCallsToBody(withTools, false);
  assert.equal(injected.parallel_tool_calls, false);
  assert.equal('parallel_tool_calls' in withTools, false);

  const withoutTools = { model: 'qwen', messages: [{ role: 'user', content: 'compact' }] };
  assert.equal('parallel_tool_calls' in applyParallelToolCallsToBody(withoutTools, false), false);
  assert.equal('parallel_tool_calls' in applyParallelToolCallsToBody(withTools, true), false);
  assert.equal('parallel_tool_calls' in applyParallelToolCallsToBody(withTools, undefined), false);

  // 2. 端到端校验 LocalModel（含无自定义 transformer 的 Ollama）发往 /v1/chat/completions 的真实 JSON 请求体
  const capturedBodies: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1,
          model: 'qwen4',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const ollama = new OllamaProvider({
    baseURL: `http://127.0.0.1:${port}`,
    staticModels: ['qwen4'],
  });
  const model = ollama.getModelSync('qwen4', { parallelToolCalls: false });
  const lm = model.getLanguageModel() as typeof localModel;

  // 带 tools 的调用必须携带 parallel_tool_calls: false
  await lm.doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [
      {
        type: 'function',
        name: 'run_js',
        description: 'run js',
        inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
      },
    ],
  });
  // 不带 tools 的调用（如压缩摘要）绝不能携带 parallel_tool_calls
  await lm.doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
  });

  assert.equal(capturedBodies.length, 2);
  assert.equal(capturedBodies[0]!.parallel_tool_calls, false);
  assert.equal('parallel_tool_calls' in capturedBodies[1]!, false);
});
