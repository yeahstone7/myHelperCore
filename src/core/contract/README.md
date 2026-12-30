# myHelperCore 架构契约规范（`src/core/contract/`）

本目录是整个仓库的**最高稳定层与唯一跨层契约中心**。

它只存放纯 TypeScript 接口与类型定义（零运行时代码、零外部实现依赖），将 Core 引擎（`src/core/`）彻底拆解为相互解耦的四层：**事件源（Event）**、**原材料（Context）**、**生产（Producer）**、**消费（Consumer）**，并通过 **`AgentFeature` 通用扩展插座**支撑上层特性（`src/features/*`，如 `src/features/skill/` 及未来的 Memory / Rules / Todo 等）完全独立于 Core 演进。

---

## 1. 整体结构与依赖方向

```mermaid
flowchart TD
    C["src/core/contract/ 全局纯契约层 (零运行时代码)"]
    EVT["src/core/event/ 事件源层 (7个核心事件 + 开放扩展注册)"]
    CTX["src/core/context/ 原材料层 (仅订阅核心事件 -> 聚合 Snippet[] -> 渲染 StepMaterial)"]
    PRD["src/core/producer/ 生产层 (单次小循环 ReAct + 压缩生产器)"]
    CON["src/core/consumer/ 消费层 (展示 / 执行工具与沙箱 / 发射 tool.completed)"]
    SHR["src/core/shared/ Core 基础共享设施 (feature-host / tools / paths / metrics)"]
    RT["src/core/runtime.ts + agent.ts (AgentRuntime 执行容器与单次直跑)"]
    SES["src/session/ 多轮会话编排层 (组合持有 AgentRuntime + 5态状态机 + session.*)"]
    WF["src/workflow/ 极简 DAG 编排层 (拓扑并发 + createAgentNode 直连 AgentRuntime + workflow.*)"]
    MOD["src/models/ 独立模型与供应商层 (BaseProvider/BaseModel + 云端实时目录 + 本地动态发现)"]
    FEA["src/features/* 独立特性扩展 (logger 恢复 / skill / checklist，仅面向 AgentFeature 编程)"]

    EVT -->|import type| C
    CTX -->|import type| C
    PRD -->|import type| C
    CON -->|import type| C
    SHR -->|import type| C
    MOD -->|import type| C
    FEA -->|import type| C

    RT --> EVT
    RT --> CTX
    RT --> PRD
    RT --> CON
    RT --> SHR
    RT --> MOD
    RT -. 可选挂载 features .-> FEA
    SES --> RT
    WF --> RT
```

### 依赖铁律（Dependency Inversion）
1. **`src/core/contract/` 零向外依赖**：只引用自身文件与底层协议类型（如 `ai` 类型），**严禁** `import` 任何具体实现层，也**严禁**硬编码具体业务特性名或上层编排名（如 Skill / Session / Workflow）。
2. **各实现层、编排层与特性模块之间严格零横向依赖**：`src/core/{event,context,producer,consumer}/`、`src/session/`、`src/workflow/`、`src/features/*` 彼此互不引用，全部只面向 `src/core/contract/` 与底层 `AgentRuntime` 编程（消费层沙箱可单向引用 `src/core/shared/tools.ts`）。
3. **跨层契约 vs 局部类型**：跨层通用契约放 `src/core/contract/`；仅属于某实现的构造配置、扩展事件或内部协议放对应模块的 `type/` 子目录（外层编排器通过 `ExtensionEventMap` 模块增强与 `bus.registerEventValidator()` 接入自定义事件）。
4. **Core 零特性与编排硬编码**：`src/core/` 只提供 7 个纯内核原子事件、通用语义块 `BlockSnippet`、无标签 `instruction` 裸指令更新、`AgentFeature` 扩展契约与底层 `AgentRuntime` 执行容器。删掉 `src/session/`、`src/workflow/` 或 `src/features/` 下任意目录，Core 仍可零改动通过编译与全部核心测试。
5. **组合持有而非重复装配**：`createAgentRuntime()` 统一完成四层组装、自动压缩与全部 `features` 挂载/释放；`src/session/` 与 `src/workflow/` 通过组合持有 `AgentRuntime` 直接复用全部内核与特性能力，零重复装配。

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
    PRD->>BUS: await emit(run.completed)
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
| [event.ts](./event.ts) | `CoreAgentEvent`、`ExtensionEventMap`、`EventBus` | 事件源契约：7 个纯内核原子事件 + 开放式扩展校验注册表 |
| [context.ts](./context.ts) | `AgentContext`、`ContextSnippet`、`BlockSnippet`、`ToolTraceSnapshot`、`StepMaterial` | 原材料层契约：事件聚合为 Snippet 与独立 `toolTrace`、槽位投影渲染与无副作用热前缀快照（`snapshotMaterial`） |
| [feature.ts](./feature.ts) | `AgentFeature` | 可插拔特性扩展契约：通过 `attach(bus)`、`getInitialEvents()` 与 `getTools(emitter)` 无侵入扩展 |
| [model.ts](./model.ts) | `ModelContract`、`ModelExecutionConfig`、`ModelDescriptor` | 极简模型执行契约（外围供应商注册与目录发现收口于 `src/models/`） |
| [producer.ts](./producer.ts) | `AgentProducer`、`CompactionProducer`、`CompactionConfig` | 生产层契约：驱动单次小循环（ReAct Loop）与独立上下文压缩生产器 |
| [consumer.ts](./consumer.ts) | `StreamConsumer`、`StreamChunk`、`ToolExecutionRecord` | 消费层契约：流展示、工具执行与领域事件发射 |
| [agent.ts](./agent.ts) | `AgentRuntime`、`AgentRuntimeOptions`、`RunAgentOptions`、`AgentRunResult` | 底层可复用执行容器契约、统一输入配置（含 `features`）与指标产物 |
| [tools.ts](./tools.ts) | `DomainToolSpec`、`ReadInput` / `WriteInput` / `EditInput` / `BashInput` | 外部领域工具与宿主原语的数据契约 |

### 3.1 事件源与 `Snippet` 不变式
- **同步屏障**：`EventEmitter.emit(event)` 必须先经 Schema 校验，再按注册顺序依次 `await` 全部监听器完成后返回，避免下一轮 `prepare()` 读到陈旧状态。
- **KV Cache 前缀冻结与语义 Diff**：原材料层由**逻辑视图（`SnippetContext`）**与**冻结前缀视图（`FrozenPrefixContext` 装饰器）**双视图协作。`SnippetContext` 维护真实逻辑状态；`FrozenPrefixContext` 在首轮冻结 `instructions` 并在后续轮次严格 Append-Only——对比第 $n$ 与 $n+1$ 轮逻辑快照，若已冻结的前缀或旧块发生更新/删除，不动历史前缀而将 Snippet 级语义 diff（`<context_update>`）追加到队尾作为用户消息。
- **单档高水位 Cache-Safe Fork 压缩与 `context.compacted`**：输入 Token 达到高水位（`contextWindow - reserveTokens`）或手动调用 `session.compact(focus?)` 时，独立 `CompactionProducer` 通过 `context.snapshotMaterial()` 原封不动复用热前缀 `instructions + tools + messages`，尾部追加 `<compact_request>`（`toolChoice: 'none'`）生成交接摘要（超窗时降级独立摘要），随后发射 `context.compacted` 事件：`SnippetContext` 精确移除折叠片段并原地写入 `<summary>`（保留 `instruction` 与活跃扩展 `BlockSnippet`），`FrozenPrefixContext` 监听后自动 `rebaseline()` 重建新基线。
- **超长工具输出无损落盘（10 KiB 索引卡片）**：`RunJsConsumer` 在输出超过 10 KiB 时将完整原文写入全局目录 `~/.myhelper/tool-outputs/`（可通过 `MYHELPER_HOME` 覆盖），仅向模型返回头尾预览、元信息、完整文件路径与克制按需读取引导，既防止上下文骤胀又保证信息零丢失、KV Cache 零破坏且不污染项目目录。
- **Turn 原子性与异常/急停回滚**：单轮 `assistantMessages` 与对应 `toolResults` 强制绑定在同一个 `TurnSnippet` 中，压缩或裁剪时不可拆散；若某步在 `model.step.completed` 之前因报错或 `AbortSignal` 急停提前退出，生产层仍必发 `run.completed (finishReason: 'error' | 'aborted')`，`SnippetContext` 原子丢弃该半截步残留的 `pendingToolResults`、复位 `inFlightStep = null`，确保所有已完成轮次完好保留且下一轮可立即健康续聊。
- **会话 5 态调度与消息投递分流**：`AgentSessionRuntime` 显式维护 `idle | running | compacting | aborting | closed` 状态：`followUp`（默认）在忙时延迟发射 `user.message` 杜绝污染在途轮次与压缩；`steer` 立刻步间注入并由生产层 `steeredThisStep` 接住末步插话；`interrupt` 立即急停在途推理与沙箱进程组后重开新一轮。
- **消费层无回拉后门**：`StreamConsumer` 不再暴露 `drainToolResults()`；工具完成后统一发射 `tool.completed`，并行工具通过 `settleStep(step)` 保证按触发顺序发完后再结束本轮。
