# myHelperCore 架构契约规范（`src/core/contract/`）

本目录是整个仓库的**最高稳定层与唯一跨层契约中心**。

它只存放纯 TypeScript 接口与类型定义（零运行时代码、零外部实现依赖），将 Core 引擎（`src/core/`）彻底拆解为相互解耦的四层：**事件源（Event）**、**原材料（Context）**、**生产（Producer）**、**消费（Consumer）**，并通过 **`AgentFeature` 通用扩展插座**支撑上层特性（`src/features/*`，如 `src/features/skill/` 及未来的 Memory / Rules / Todo 等）完全独立于 Core 演进。

---

## 1. 整体结构与依赖方向

```mermaid
flowchart TD
    C["src/core/contract/ 全局纯契约层 (零运行时代码)"]
    EVT["src/core/event/ 事件源层 (InMemoryEventBus + Zod Schema)"]
    CTX["src/core/context/ 原材料层 (主动订阅事件 -> 聚合 Snippet[] -> 渲染 StepMaterial)"]
    PRD["src/core/producer/ 生产层 (单次小循环 ReAct + 发射 run.completed)"]
    SES["src/core/session/ 会话层 (外部事件驱动的大循环 + 串行队列 + session.ended)"]
    CON["src/core/consumer/ 消费层 (展示 / 执行工具与沙箱 / 发射 tool.completed)"]
    MOD["src/core/model/ 模型与供应商层 (BaseProvider/BaseModel + 云端实时目录 + 本地动态发现)"]
    SHR["src/core/shared/ Core 基础共享设施 (feature-host / tools / model / metrics)"]
    FEA["src/features/* 独立特性扩展 (如 skill/，仅面向 AgentFeature 编程)"]
    ASM["装配入口 (src/core/agent.ts / base/agent.ts / src/index.ts)"]

    EVT -->|import type| C
    CTX -->|import type| C
    PRD -->|import type| C
    SES -->|import type| C
    CON -->|import type| C
    MOD -->|import type| C
    SHR -->|import type| C
    FEA -->|import type| C

    ASM --> EVT
    ASM --> CTX
    ASM --> PRD
    ASM --> SES
    ASM --> CON
    ASM --> MOD
    ASM --> SHR
    ASM -. 可选挂载 features .-> FEA
```

### 依赖铁律（Dependency Inversion）
1. **`src/core/contract/` 零向外依赖**：只引用自身文件与底层协议类型（如 `ai` 类型），**严禁** `import` 任何具体实现层，也**严禁**硬编码具体业务特性名（如 Skill）。
2. **各实现层与特性模块之间严格零横向依赖**：`src/core/event/`、`src/core/context/`、`src/core/producer/`、`src/core/session/`、`src/core/consumer/`、`src/features/*` 彼此互不引用，全部只面向 `src/core/contract/` 编程（消费层沙箱可单向引用 `src/core/shared/tools.ts`）。
3. **跨层契约 vs 局部类型**：跨层通用契约放 `src/core/contract/`；仅属于某实现的构造配置、数据模型或内部协议放对应模块的 `type/` 子目录。
4. **Core 零特性硬编码**：`src/core/` 只提供三个通用插座——通用语义块 `BlockSnippet`、通用片段事件 `snippet.upserted` / `snippet.removed`、`AgentFeature` 扩展契约与通用宿主挂载器 `src/core/shared/feature-host.ts`。删掉 `src/features/` 下任意特性目录，Core 仍可零改动通过编译与全部核心测试。
5. **外层装配入口负责连线**：如 `src/core/agent.ts`、`base/agent.ts` 创建 `EventBus`，通过 `feature-host.ts` 收集特性提供的领域工具并挂载 `features`，调用 `context.attach(eventBus)`，装配消费者与生产者，并在 `finally` 中统一 `flush`、`close` 与逆序解绑。

---

## 2. 事件驱动多轮闭环时序

高频逐字流（`StreamChunk`）经 `StreamConsumer.consume(chunk)` 零开销透传；低频语义事件（带 Zod Schema 校验）统一通过 `EventBus` 广播并按 `await emit` 保障轮次屏障：

```mermaid
sequenceDiagram
    participant ASM as 装配入口 (runAgent)
    participant FEA as 扩展特性 (src/features/*)
    participant BUS as 事件源层 (EventBus)
    participant CTX as 原材料层 (SnippetContext)
    participant PRD as 生产层 (AgentProducer)
    participant CON as 消费层 (StreamConsumer)

    ASM->>FEA: getTools(bus) 收集特性领域工具
    ASM->>CTX: context.attach(bus)
    ASM->>FEA: attach(bus)
    FEA->>BUS: await emit(snippet.upserted [slot=instruction])
    ASM->>BUS: await emit(user.message)
    Note over CTX: 主动订阅事件并聚合为 Snippet[]

    ASM->>PRD: produce(context, consumer, bus)
    loop step = 0 .. maxSteps - 1
        PRD->>CTX: prepare(step)
        CTX-->>PRD: StepMaterial (按 instruction / timeline 槽位渲染)
        PRD->>PRD: 单步 streamText (onChunk -> consumer.consume)
        CON->>BUS: await emit(snippet.upserted / snippet.removed / tool.completed)
        PRD->>CON: await settleStep(step)
        PRD->>BUS: await emit(model.step.completed)
        Note over CTX: 原子封箱 TurnSnippet 并在其后追加步内动态 BlockSnippet
        PRD->>PRD: 若本轮无 toolCalls 则跳出循环
    end
    PRD->>BUS: await emit(session.ended)
    PRD-->>ASM: AgentRunResult
    ASM->>CON: flush() & close()
    ASM->>FEA: detach()
    ASM->>CTX: detach()
```

---

## 3. 契约清单与核心约束

| 文件 | 核心类型 / 接口 | 职责定位 |
| :--- | :--- | :--- |
| [index.ts](./index.ts) | 统一类型出口 | 聚合转发全部契约，供外部一次性 `import type` |
| [event.ts](./event.ts) | `AgentEvent`、`EventSource`、`EventEmitter`、`EventBus` | 事件源契约：只读订阅与强类型 Schema 发射 |
| [context.ts](./context.ts) | `AgentContext`、`ContextSnippet`、`BlockSnippet`、`StepMaterial` | 原材料层契约：事件聚合为 Snippet、槽位投影渲染与无副作用热前缀快照（`snapshotMaterial`） |
| [feature.ts](./feature.ts) | `AgentFeature` | 可插拔特性扩展契约：通过 `attach(bus)` 与 `getTools(emitter)` 无侵入扩展 |
| [model.ts](./model.ts) | `ModelContract`、`ModelProviderContract`、`ModelRegistryContract`、`ModelDescriptor` | 模型与供应商抽象契约：统一云端实时目录模型与本地动态发现模型的能力、窗口上限与执行参数 |
| [producer.ts](./producer.ts) | `AgentProducer`、`CompactionProducer`、`CompactionConfig` | 生产层契约：驱动单次小循环（ReAct Loop）与独立上下文压缩生产器 |
| [session.ts](./session.ts) | `AgentSession`、`AgentSessionState`、`SendMessageOptions` | 会话层契约：5 态显式状态机、`followUp/steer/interrupt` 投递分流、全链路急停 `abort()` 与统一关闭 |
| [consumer.ts](./consumer.ts) | `StreamConsumer`、`StreamChunk`、`ToolExecutionRecord` | 消费层契约：流展示、工具执行与领域事件发射 |
| [agent.ts](./agent.ts) | `RunAgentOptions`、`StepMetric`、`ToolCallMetric`、`AgentRunResult` | 跨场景统一输入配置（含 `features`）与指标产物 |
| [tools.ts](./tools.ts) | `DomainToolSpec`、`ReadInput` / `WriteInput` / `EditInput` / `BashInput` | 外部领域工具与宿主原语的数据契约 |

### 3.1 事件源与 `Snippet` 不变式
- **同步屏障**：`EventEmitter.emit(event)` 必须先经 Schema 校验，再按注册顺序依次 `await` 全部监听器完成后返回，避免下一轮 `prepare()` 读到陈旧状态。
- **KV Cache 前缀冻结与语义 Diff**：原材料层由**逻辑视图（`SnippetContext`）**与**冻结前缀视图（`FrozenPrefixContext` 装饰器）**双视图协作。`SnippetContext` 维护真实逻辑状态；`FrozenPrefixContext` 在首轮冻结 `instructions` 并在后续轮次严格 Append-Only——对比第 $n$ 与 $n+1$ 轮逻辑快照，若已冻结的前缀或旧块发生更新/删除，不动历史前缀而将 Snippet 级语义 diff（`<context_update>`）追加到队尾作为用户消息。
- **单档高水位 Cache-Safe Fork 压缩与 `context.compacted`**：输入 Token 达到高水位（`contextWindow - reserveTokens`）或手动调用 `session.compact(focus?)` 时，独立 `CompactionProducer` 通过 `context.snapshotMaterial()` 原封不动复用热前缀 `instructions + tools + messages`，尾部追加 `<compact_request>`（`toolChoice: 'none'`）生成交接摘要（超窗时降级独立摘要），随后发射 `context.compacted` 事件：`SnippetContext` 精确移除折叠片段并原地写入 `<summary>`（保留 `instruction` 与活跃扩展 `BlockSnippet`），`FrozenPrefixContext` 监听后自动 `rebaseline()` 重建新基线。
- **超长工具输出无损落盘（10 KiB 索引卡片）**：`RunJsConsumer` 在输出超过 10 KiB 时将完整原文写入全局目录 `~/.myhelper/tool-outputs/`（可通过 `MYHELPER_HOME` 覆盖），仅向模型返回头尾预览、元信息、完整文件路径与克制按需读取引导，既防止上下文骤胀又保证信息零丢失、KV Cache 零破坏且不污染项目目录。
- **Turn 原子性与异常/急停回滚**：单轮 `assistantMessages` 与对应 `toolResults` 强制绑定在同一个 `TurnSnippet` 中，压缩或裁剪时不可拆散；若某步在 `model.step.completed` 之前因报错或 `AbortSignal` 急停提前退出，生产层仍必发 `run.completed (finishReason: 'error' | 'aborted')`，`SnippetContext` 原子丢弃该半截步残留的 `pendingToolResults`、复位 `inFlightStep = null`，确保所有已完成轮次完好保留且下一轮可立即健康续聊。
- **会话 5 态调度与消息投递分流**：`AgentSessionRuntime` 显式维护 `idle | running | compacting | aborting | closed` 状态：`followUp`（默认）在忙时延迟发射 `user.message` 杜绝污染在途轮次与压缩；`steer` 立刻步间注入并由生产层 `steeredThisStep` 接住末步插话；`interrupt` 立即急停在途推理与沙箱进程组后重开新一轮。
- **消费层无回拉后门**：`StreamConsumer` 不再暴露 `drainToolResults()`；工具完成后统一发射 `tool.completed`，并行工具通过 `settleStep(step)` 保证按触发顺序发完后再结束本轮。
