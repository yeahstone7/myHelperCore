import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { InMemoryEventBus } from '../src/core/event/bus.ts';
import { createSkillFeature } from '../src/features/skill/index.ts';
import { localModel } from '../src/models/index.ts';
import {
  createAgentNode,
  DagWorkflow,
  runDagWorkflow,
  validateDagGraph,
} from '../src/workflow/index.ts';

type DoStreamResult = Awaited<ReturnType<typeof localModel.doStream>>;
type StreamPart = DoStreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** 构造单轮纯文本结束流，供 mock `localModel.doStream` 使用。 */
function makeTextStream(text: string): DoStreamResult {
  const parts: StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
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

test('validateDagGraph rejects empty ids, duplicates, self-dependencies, unknown deps, and cycles', () => {
  assert.throws(() => validateDagGraph([{ id: ' ', run: () => 1 }]), /non-empty/);
  assert.throws(
    () =>
      validateDagGraph([
        { id: 'a', run: () => 1 },
        { id: 'a', run: () => 2 },
      ]),
    /Duplicate node id/
  );
  assert.throws(
    () => validateDagGraph([{ id: 'a', deps: ['a'], run: () => 1 }]),
    /Self-dependency/
  );
  assert.throws(
    () => validateDagGraph([{ id: 'b', deps: ['missing'], run: () => 1 }]),
    /Unknown dependency/
  );
  assert.throws(
    () =>
      validateDagGraph([
        { id: 'a', deps: ['c'], run: () => 1 },
        { id: 'b', deps: ['a'], run: () => 2 },
        { id: 'c', deps: ['b'], run: () => 3 },
      ]),
    /Cycle detected/
  );

  // 合法菱形图返回满足依赖偏序的拓扑序列（重复依赖声明自动去重）
  const order = validateDagGraph([
    { id: 'join', deps: ['left', 'right', 'left'], run: () => 0 },
    { id: 'left', deps: ['root'], run: () => 1 },
    { id: 'right', deps: ['root'], run: () => 2 },
    { id: 'root', run: () => 3 },
  ]);
  assert.equal(order[0], 'root');
  assert.equal(order[3], 'join');
});

test('DagWorkflow executes parallel fan-out, respects concurrency cap, supports conditional branches and diamond join', async () => {
  let active = 0;
  let maxObservedConcurrency = 0;
  const bus = new InMemoryEventBus();

  const workflow = new DagWorkflow<{ mode: 'fast' | 'deep'; base: number }>()
    .addNode({
      id: 'seed',
      run: async (ctx) => ctx.input.base * 10,
    })
    .addNode({
      id: 'branchA',
      deps: ['seed'],
      when: (ctx) => ctx.input.mode === 'fast',
      run: async (ctx) => {
        active++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, active);
        await delay(20);
        active--;
        return ctx.getResult<number>('seed') + 1;
      },
    })
    .addNode({
      id: 'branchB',
      deps: ['seed'],
      when: (ctx) => ctx.input.mode === 'deep',
      run: async (ctx) => ctx.getResult<number>('seed') + 99,
    })
    .addNode({
      id: 'sidecar',
      deps: ['seed'],
      run: async (ctx) => {
        active++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, active);
        await delay(20);
        active--;
        return ctx.getResult<number>('seed') + 2;
      },
    })
    .addNode({
      id: 'merge',
      deps: ['branchA', 'branchB', 'sidecar'],
      runOnSkippedDeps: true,
      run: (ctx) => {
        const picked =
          ctx.outcomes.branchA?.status === 'completed'
            ? ctx.getResult<number>('branchA')
            : ctx.getResult<number>('branchB');
        return picked + ctx.getResult<number>('sidecar');
      },
    });

  const result = await workflow.run(
    { mode: 'fast', base: 3 },
    { workflowId: 'wf-diamond', concurrency: 2, eventBus: bus }
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.workflowId, 'wf-diamond');
  assert.equal(maxObservedConcurrency, 2);
  assert.equal(result.outcomes.branchA?.status, 'completed');
  assert.equal(result.outcomes.branchB?.status, 'skipped');
  assert.equal(result.outcomes.merge?.status, 'completed');
  assert.equal(result.outputs.merge, 63);

  const eventTypes = bus.getHistory().map((e) => e.type);
  assert.equal(eventTypes[0], 'workflow.started');
  assert.equal(eventTypes.at(-1), 'workflow.completed');
  assert.ok(eventTypes.includes('workflow.node.started'));
  assert.ok(eventTypes.includes('workflow.node.completed'));
});

test('runDagWorkflow supports fail-fast abort propagation and continue policy for isolated branches', async () => {
  // 1. fail-fast：节点失败立即向兄弟节点发出 AbortSignal，并跳过下游节点
  let siblingSawAbort = false;
  const failFastRes = await runDagWorkflow(
    [
      {
        id: 'boom',
        run: async () => {
          await delay(10);
          throw new Error('node boom');
        },
      },
      {
        id: 'sibling',
        run: async (ctx) => {
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) {
              siblingSawAbort = true;
              resolve();
              return;
            }
            ctx.signal?.addEventListener(
              'abort',
              () => {
                siblingSawAbort = true;
                resolve();
              },
              { once: true }
            );
          });
          return 'stopped';
        },
      },
      {
        id: 'downstream',
        deps: ['boom'],
        run: () => 'should not run',
      },
    ],
    null,
    { onNodeError: 'fail-fast' }
  );

  assert.equal(failFastRes.status, 'failed');
  assert.equal(siblingSawAbort, true);
  assert.equal(failFastRes.outcomes.boom?.status, 'failed');
  assert.match(failFastRes.outcomes.boom?.error ?? '', /node boom/);
  assert.equal(failFastRes.outcomes.downstream?.status, 'skipped');

  // 2. continue：仅跳过失败节点的受影响下游，无关分支仍正常完成
  const continueRes = await runDagWorkflow(
    [
      {
        id: 'bad',
        run: () => {
          throw new Error('partial fail');
        },
      },
      {
        id: 'badChild',
        deps: ['bad'],
        run: () => 'skipped',
      },
      {
        id: 'independent',
        run: async () => {
          await delay(10);
          return 'ok-branch';
        },
      },
    ],
    null,
    { onNodeError: 'continue' }
  );

  assert.equal(continueRes.status, 'failed');
  assert.equal(continueRes.outcomes.bad?.status, 'failed');
  assert.equal(continueRes.outcomes.badChild?.status, 'skipped');
  assert.equal(continueRes.outcomes.independent?.status, 'completed');
  assert.equal(continueRes.outputs.independent, 'ok-branch');

  // 3. 外部 AbortSignal 主动取消时工作流状态归类为 aborted
  const ac = new AbortController();
  ac.abort(new Error('user cancel'));
  const abortedRes = await runDagWorkflow([{ id: 'only', run: () => 'never' }], null, {
    signal: ac.signal,
  });
  assert.equal(abortedRes.status, 'aborted');
  assert.equal(abortedRes.outcomes.only?.status, 'skipped');
});

test('createAgentNode runs AgentRuntime directly with Features and zero Session coupling across a multi-node DAG', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-dag-agent-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const seenPrompts: string[] = [];
  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const fullText = JSON.stringify(request.prompt);
    seenPrompts.push(fullText);

    if (fullText.includes('ANALYZE_FRONTEND')) {
      assert.match(fullText, /STYLE_RULE_FROM_FEATURE/);
      return makeTextStream('FE_REPORT: clean');
    }
    if (fullText.includes('ANALYZE_BACKEND')) {
      return makeTextStream('BE_REPORT: 1 warning');
    }
    if (fullText.includes('SYNTHESIZE_FINAL')) {
      assert.match(fullText, /FE_REPORT: clean/);
      assert.match(fullText, /BE_REPORT: 1 warning/);
      return makeTextStream('FINAL_SUMMARY: fe ok, be 1 warning');
    }
    throw new Error(`Unexpected prompt: ${fullText}`);
  });

  const workflowBus = new InMemoryEventBus();
  const nodeBus = new InMemoryEventBus();

  const dag = new DagWorkflow<string>()
    .addNode(
      createAgentNode<string, string>({
        id: 'frontend',
        runtime: {
          cwd,
          maxSteps: 2,
          eventBus: nodeBus,
          features: [
            createSkillFeature([
              {
                name: 'fe-rule',
                description: 'Frontend rule',
                content: 'STYLE_RULE_FROM_FEATURE',
                alwaysActive: true,
              },
            ]),
          ],
        },
        prompt: (ctx) => `ANALYZE_FRONTEND for ${ctx.input}`,
        selectOutput: (res) => res.finalText,
      })
    )
    .addNode(
      createAgentNode<string, string>({
        id: 'backend',
        runtime: { cwd, maxSteps: 2 },
        prompt: (ctx) => `ANALYZE_BACKEND for ${ctx.input}`,
        selectOutput: (res) => res.finalText,
      })
    )
    .addNode(
      createAgentNode<string, string>({
        id: 'summarize',
        deps: ['frontend', 'backend'],
        runtime: { cwd, maxSteps: 2 },
        prompt: (ctx) =>
          `SYNTHESIZE_FINAL:\n- ${ctx.getResult<string>('frontend')}\n- ${ctx.getResult<string>('backend')}`,
        selectOutput: (res) => res.finalText,
      })
    );

  const result = await dag.run('repo-alpha', { eventBus: workflowBus });

  assert.equal(result.status, 'completed');
  assert.equal(result.outputs.frontend, 'FE_REPORT: clean');
  assert.equal(result.outputs.backend, 'BE_REPORT: 1 warning');
  assert.equal(result.outputs.summarize, 'FINAL_SUMMARY: fe ok, be 1 warning');
  assert.equal(seenPrompts.length, 3);

  // 验证节点内部走纯 AgentRuntime 核心事件（零 session.started / session.ended）
  const nodeEventTypes = nodeBus.getHistory().map((e) => e.type);
  assert.equal(nodeEventTypes.includes('session.started'), false);
  assert.equal(nodeEventTypes.includes('session.ended'), false);
  assert.deepEqual(nodeEventTypes, [
    'snippet.upserted',
    'user.message',
    'model.step.completed',
    'run.completed',
  ]);
});

test('createAgentNode automatically compacts context mid-run inside AgentRuntime without AgentSessionRuntime', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-dag-compact-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  let streamStep = 0;
  let compactCalls = 0;
  let step1SawSummary = false;

  t.mock.method(localModel, 'doStream', async (request: Parameters<typeof localModel.doStream>[0]) => {
    const idx = streamStep++;
    if (idx === 0) {
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({
              type: 'tool-call',
              toolName: 'run_js',
              toolCallId: 'dag-c0',
              input: JSON.stringify({ reason: 'build', code: 'return 123' }),
            });
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
              usage: {
                inputTokens: { total: 900, noCache: 900, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 0, reasoning: 5 },
              },
            });
            controller.close();
          },
        }),
      };
    }

    step1SawSummary = JSON.stringify(request.prompt).includes('DAG_NODE_COMPACTED_SUMMARY');
    return makeTextStream('COMPACTED_NODE_DONE');
  });

  t.mock.method(localModel, 'doGenerate', async () => {
    compactCalls++;
    return {
      content: [{ type: 'text', text: 'DAG_NODE_COMPACTED_SUMMARY' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 910, noCache: 10, cacheRead: 900, cacheWrite: 0 },
        outputTokens: { total: 15, text: 15, reasoning: 0 },
      },
      warnings: [],
    };
  });

  const nodeBus = new InMemoryEventBus();
  const result = await runDagWorkflow(
    [
      createAgentNode<string, string>({
        id: 'long-node',
        runtime: {
          cwd,
          maxSteps: 3,
          eventBus: nodeBus,
          compaction: { enabled: true, contextWindow: 1000, reserveTokens: 200 },
        },
        prompt: (ctx) => ctx.input,
        selectOutput: (res) => res.finalText,
      }),
    ],
    'Run a long single-node task'
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.outputs['long-node'], 'COMPACTED_NODE_DONE');
  assert.equal(compactCalls, 1);
  assert.equal(step1SawSummary, true);
  assert.ok(nodeBus.getHistory().some((e) => e.type === 'context.compacted'));
});
