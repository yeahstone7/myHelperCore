import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgent } from '../src/agent.ts';
import { requestedCalls } from '../src/metrics.ts';
import { localModel } from '../src/model.ts';

test('run_js registers one tool and passes nested QuickJS results through the SDK', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'myhelper-agent-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const code = 'const [t] = await tools.list({query:"echo"}); return await tools.call(t.name,{x:7})';
  let round = 0;

  // 模拟两轮模型响应：第 1 轮触发 run_js 并验证延迟 Schema 未泄露，第 2 轮校验回传结果后收敛
  t.mock.method(localModel, 'doGenerate', async (request: Parameters<typeof localModel.doGenerate>[0]) => {
    assert.deepEqual(
      request.tools?.map((tool) => tool.name),
      ['run_js']
    );
    const first = round++ === 0;
    if (first) {
      assert.doesNotMatch(JSON.stringify(request.prompt), /hidden_field/);
    } else {
      assert.match(JSON.stringify(request.prompt.at(-1)), /message-7/);
    }
    const reason = first ? 'tool-calls' : 'stop';
    return {
      content: first
        ? [{ type: 'tool-call', toolName: 'run_js', toolCallId: 'call-1', input: JSON.stringify({ code }) }]
        : [{ type: 'text', text: 'done' }],
      finishReason: { unified: reason, raw: reason },
      warnings: [],
      usage: {
        inputTokens: { total: 5, noCache: 3, cacheRead: 2, cacheWrite: 0 },
        outputTokens: { total: 3, text: 2, reasoning: 1 },
      },
    };
  });

  // 运行会话并校验轮次、顶层/内部工具调用计数与 Token 汇总
  const result = await runAgent({
    cwd,
    prompt: 'Use echo once.',
    maxSteps: 2,
    deferDomainSchemas: true,
    extraTools: [
      {
        name: 'demo__echo',
        namespace: 'demo',
        description: 'echo',
        inputSchema: { type: 'object', properties: { hidden_field: { type: 'string' } } },
        execute: ({ x }) => 'message-' + x,
      },
    ],
  });

  assert.equal(result.finalText, 'done');
  assert.equal(result.stepCount, 2);
  assert.equal(result.totalToolCalls, 1);
  assert.equal(result.toolErrors, 0);
  assert.equal(result.innerHelperCalls.list_tools, 1);
  assert.equal(result.innerHelperCalls.call_tool, 1);
  assert.equal(result.totalTokens, 16);
});

test('a direct call to a JS helper is counted as an attempt, never executed by the SDK', async (t) => {
  // 模拟模型误将内部辅助名 tools.read 当作顶层工具调用，验证仅计入尝试次数而不实际执行
  let first = true;
  t.mock.method(localModel, 'doGenerate', async () => {
    const toolCall = first;
    first = false;
    return {
      content: toolCall
        ? [{ type: 'tool-call', toolName: 'tools.read', toolCallId: 'bad', input: '{"path":"unknown"}' }]
        : [{ type: 'text', text: 'finished' }],
      finishReason: { unified: toolCall ? 'tool-calls' : 'stop', raw: 'test' },
      warnings: [],
      usage: {
        inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    };
  });

  const result = await runAgent({ cwd: tmpdir(), prompt: 'Invalid call test', maxSteps: 2 });
  assert.equal(result.totalToolCalls, 0);
  assert.equal(result.innerHelperCalls.read, 0);
  assert.equal(requestedCalls(result), 1);
});
