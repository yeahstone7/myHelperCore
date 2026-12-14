# myHelperCore 架构契约规范（`src/contract/`）

本目录是整个仓库的**最高稳定层与唯一跨层契约中心**。

它只存放纯 TypeScript 接口与类型定义（零运行时代码、零外部实现依赖），用于把一个 Agent 彻底拆解为相互解耦的三层：**提供原材料（Context）**、**生产（Producer）**、**消费（Consumer）**。只要遵循这里的契约，就可以在不修改既有实现的前提下，像搭积木一样为不同业务场景快速组装出全新的 Agent。

---

## 1. 整体结构与依赖方向

```mermaid
flowchart TD
    C["src/contract/ （全局纯契约层）<br/>AgentContext / AgentProducer / StreamConsumer / AgentRunResult / DomainToolSpec"]

    CTX["src/context/ （第一层：原材料）<br/>系统指令、工具 Schema、私有 messages 历史<br/>零外部副作用"]
    PRD["src/producer/ （第二层：生产）<br/>内置 AgentLoop、单步流式推理、指标汇总<br/>工具无关、沙箱无关、展示无关"]
    CON["src/consumer/ （第三层：消费）<br/>一切由模型输出驱动的副作用<br/>终端展示 / 组合广播 / 工具调用 / 隔离沙箱"]

    ASM["装配入口（场景 Agent）<br/>src/agent.ts / base/agent.ts / 未来任意新场景 Agent"]

    CTX -->|import type| C
    PRD -->|import type| C
    CON -->|import type| C

    ASM --> CTX
    ASM --> PRD
    ASM --> CON
```

### 依赖铁律（Dependency Inversion）
1. **`src/contract/` 零向外依赖**：契约目录内只能引用自身文件与底层协议类型（如 `ai` 的类型定义），**严禁** `import` `src/context/`、`src/producer/`、`src/consumer/` 或任何具体实现。
2. **三层之间零横向依赖**：
   - `src/context/` 不依赖 `src/producer/`、`src/consumer/`；
   - `src/producer/` 不依赖 `src/context/`、`src/consumer/` 的任何实现文件；
   - `src/consumer/` 不依赖 `src/context/`、`src/producer/`。
3. **跨层契约 vs 局部类型**：
   - 跨层、跨场景通用的核心抽象放 **`src/contract/`**；
   - 仅属于某个具体实现的构造配置或内部状态（如 `ConversationContextOptions`、`AgentProducerOptions`、`ConsoleStreamConsumerOptions`、沙箱内部消息协议 `protocol.ts`）放各自实现目录下的 **`type/`** 文件夹。
4. **只有最外层装配入口认识具体实现**：如 `src/agent.ts`（Code-Mode Agent）、`base/agent.ts`（传统 4 工具对照组）或未来新场景的入口文件，负责将具体三层实例拼装起来运行并触发收尾清理。

---

## 2. 多轮反馈闭环时序

“原材料 → 生产 → 消费”在单轮内是单向流水线；多轮 Agent 的关键在于**消费层执行工具产出的结果经由生产层回写到原材料层**，形成闭环：

```mermaid
sequenceDiagram
    participant ASM as 装配入口 (runAgent / 新场景)
    participant PRD as 生产层 (AgentProducer)
    participant CTX as 原材料层 (AgentContext)
    participant CON as 消费层 (StreamConsumer)

    ASM->>PRD: produce(context, consumer)
    loop step = 0 .. maxSteps - 1
        PRD->>CTX: prepare(step)
        CTX-->>PRD: StepMaterial { instructions, messages, tools }
        PRD->>PRD: 启动单步流式模型推理（无 stopWhen，工具无 execute）
        loop 每个流式分片 StreamChunk
            PRD->>CON: consume(chunk)
            Note over CON: 展示型消费者实时打印/推送<br/>执行型消费者遇到合法 tool-call 时执行并转发 tool-result
        end
        PRD->>CON: drainToolResults()
        CON-->>PRD: ToolExecutionRecord[]
        PRD->>CTX: commit(responseMessages, toolResultParts)
        Note over CTX: 唯一写入口：更新私有 messages 历史
        PRD->>PRD: 统计本轮耗时/Token；若本轮无 toolCalls 则跳出循环
    end
    PRD-->>ASM: AgentRunResult
    ASM->>CON: flush() & close()
```

---

## 3. 契约文件清单与接口约束

| 文件 | 核心类型 / 接口 | 职责定位 |
| :--- | :--- | :--- |
| [index.ts](./index.ts) | 统一类型出口 | 聚合转发全部契约，供外部一次性 `import type` |
| [context.ts](./context.ts) | `AgentContext`、`StepMaterial`、`AgentPromptInput` | 原材料层契约：领料与回库 |
| [producer.ts](./producer.ts) | `AgentProducer` | 生产层契约：驱动多轮循环并产出结果 |
| [consumer.ts](./consumer.ts) | `StreamConsumer`、`StreamChunk`、`ToolCallHandler`、`ToolExecutionRecord` 等 | 消费层契约：统一消费所有模型输出事件 |
| [agent.ts](./agent.ts) | `RunAgentOptions`、`StepMetric`、`ToolCallMetric`、`AgentRunResult` | 跨场景统一的输入配置与标准指标产物 |
| [tools.ts](./tools.ts) | `DomainToolSpec`、`ReadInput` / `WriteInput` / `EditInput` / `BashInput` / `BashResult` | 外部领域工具与宿主原语的数据契约 |

### 3.1 原材料层契约：`AgentContext`（[context.ts](./context.ts)）
- **唯一状态所有权**：`messages` 属于原材料层私有状态，生产层与消费层不得直接修改。
- **`prepare(step: number): StepMaterial | Promise<StepMaterial>`**：
  - `step` 从 `0` 开始递增；
  - 返回的 `messages` 应为快照副本（不暴露内部数组引用，且初始化时浅拷贝调用方入参，避免原地篡改）；
  - 返回的 `tools` 仅声明 `description` 与 `inputSchema`，**不挂载 `execute`**（将执行权留在消费层）；
  - 异步签名允许在领料前执行上下文压缩（Compaction）、向量检索记忆召回、动态加载技能/工具等异步操作。
- **`commit(responseMessages, toolResults): void`**：
  - 全系统唯一的 `messages` 写入口，按序追加本步 `responseMessages` 与（若有）`{ role: 'tool', content: toolResults }`；
  - 可在此处顺带完成持久化落盘或会话审计。
- **安全边界**：默认不允许在用户传入的 `messages` 数组中夹带 `role: 'system'`（遵循 AI SDK v7 默认 `allowSystemInMessages = false`，系统指令统一经由 `instructions` 下发）。

### 3.2 生产层契约：`AgentProducer`（[producer.ts](./producer.ts)）
- **`produce(context: AgentContext, consumer: StreamConsumer): Promise<AgentRunResult>`**：
  - 每轮调用一次单步流式推理（默认单步，不由 SDK 托管多步黑盒循环）；
  - 将模型产出的**全部** `StreamChunk` 逐条交由 `consumer.consume(chunk)` 消费；
  - 每步结束调用 `consumer.drainToolResults?.()` 取回消费层产出的工具记录，用于累加指标与调用 `context.commit(...)`；
  - 若本步 `toolCalls.length === 0` 则自然收敛退出，否则持续至 `maxSteps` 上限；
  - **错误根因保真**：流式过程发生异常时，必须捕获并抛出首个真实根因错误，不能被泛化的 `NoOutputGeneratedError` 掩盖。

### 3.3 消费层契约：`StreamConsumer`（[consumer.ts](./consumer.ts)）
- **`consume(chunk: StreamChunk): void | PromiseLike<void>`**：
  - 接收模型吐出的全部事件分片（思考、正文、工具入参/调用/结果/错误、轮次起止等）；
  - 若返回 `Promise`，生产线会等待落定后再推送下一条分片（可用于背压控制或串行工具执行）；
  - 执行型消费者**必须忽略** `chunk.invalid === true` 或 `chunk.providerExecuted === true` 的 `tool-call`，避免与 SDK 校验拦截或服务端内置工具产生重复执行。
- **`drainToolResults?(): ToolExecutionRecord[] | Promise<ToolExecutionRecord[]>`**：
  - 可选方法；仅执行型消费者（或聚合组合器 `CompositeStreamConsumer`）实现；
  - 必须按工具触发顺序返回本步全部 `ToolExecutionRecord`，并在取走后清空当前步暂存。
- **`flush?(): void | PromiseLike<void>`**：
  - 可选方法；在会话结束（无论正常还是异常）的 `finally` 中调用，用于闭合未换行输出、冲刷缓冲。
- **`close?(): void | PromiseLike<void>`**：
  - 可选方法；在会话结束的 `finally` 中调用，用于释放消费者持有的外部运行资源（如终止 QuickJS Worker、关闭数据库连接或网络连接）。
- **CLI 通道约定**：面向终端展示的消费者应将正文增量（`text-delta`）输出到 `stdout`，其余思考、工具、轮次与错误日志输出到 `stderr`。

---

## 4. 如何基于契约扩展不同场景的新 Agent

针对不同业务场景，只需替换或新增三层中的对应实现，再用极薄的装配函数组合即可：

| 目标场景 | 原材料层（`AgentContext`） | 生产层（`AgentProducer`） | 消费层（`StreamConsumer`） |
| :--- | :--- | :--- | :--- |
| **Code-Mode 编程 Agent**（当前主线） | `createCodeModeContext`（`run_js` 单工具） | `AiSdkAgentProducer` | `Composite([ConsoleStreamConsumer, RunJsConsumer])` |
| **传统多工具 Agent**（当前 `base/` 对照组） | `ConversationContext`（4 基础工具 + 领域工具） | `AiSdkAgentProducer` | `Composite([可选观察者, ToolCallConsumer(parallel)])` |
| **Web SSE 实时客服 / 助手** | 自定义 `SupportContext`（知识库检索 + 业务工单工具） | `AiSdkAgentProducer` | `Composite([SseStreamConsumer, ToolCallConsumer])` |
| **长程研究 / 自动压缩 Agent** | `CompactingContext`（在 `prepare()` 超阈值自动摘要 `messages`） | `AiSdkAgentProducer` | `Composite([FileLogConsumer, RunJsConsumer])` |
| **人工审批 / 高危拦截 Agent** | 任意 `AgentContext` | `AiSdkAgentProducer` | `Composite([ConsoleStreamConsumer, ApprovalToolConsumer])` |
| **离线单测 / 回放评测** | `ConversationContext` | `MockReplayProducer`（免真实 LLM 调用） | `RecordingConsumer` + `ToolCallConsumer` |

### 最小装配模板

```ts
import type { AgentContext, AgentProducer, AgentRunResult, StreamConsumer } from './contract/index.ts';

export async function runCustomAgent(
  context: AgentContext,
  producer: AgentProducer,
  consumer: StreamConsumer
): Promise<AgentRunResult> {
  try {
    return await producer.produce(context, consumer);
  } finally {
    await consumer.flush?.();
    await consumer.close?.();
  }
}
```

---

## 5. 契约演进原则

1. **只做向后兼容的增量扩展**：给契约接口新增能力时，优先使用可选字段或可选方法（如 `drainToolResults?`、`close?`），避免破坏已有场景实现。
2. **严禁泄漏具体实现类型**：不要把 `QuickJsRunner`、`process.stdout`、某家 SDK 的专有运行期对象引入 `src/contract/`。
3. **任何契约改动必须同步验证**：
   ```sh
   npm run typecheck
   npm test
   ```
