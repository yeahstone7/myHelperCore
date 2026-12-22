# myHelperCore 开发规范

本仓库是极简 Code-Mode Agent Core：对大模型只暴露唯一的 `run_js` 工具，在独立 `Worker` 线程的 QuickJS (WASM) 沙箱中执行脚本，并通过主线程桥接调用宿主工具。

## 1. 注释规范

- **所有函数、类、类方法、接口（`interface`）、类型别名（`type`）都必须有简洁清晰的中文注释**（优先使用 `/** ... */` JSDoc 格式，一句话讲清职责与边界）。
- **字段注释**：含义自解释的普通字段（如 `name`、`cwd`、`code`）可以不写注释；语义不直观、有单位/索引约定或特殊约束的**复杂字段**（如 1-indexed、字节/秒单位、含缓存/未执行尝试等）最好补上简短注释。
- **函数内段落小标题**：在偏长函数中，若空行后紧跟一段 3~8 行且意图不够直白的逻辑块，在段首加一句极简**意图小标题**（说清“这一段在干什么/为什么”）；短函数（≤8 行）、守卫检查、简单 `return` 等一眼自解释的段落只用空行分隔，**不写复述语法的废话注释**。

## 2. 目录与文件组织规范

### 2.1 四段分层目录（Core 内核 / 编排层 / 外围生态 / 入口外壳）
- **`src/core/`（极简纯单次执行内核）**：高内聚内核目录，严禁硬编码具体上层业务特性、交互会话状态机与外围供应商发现逻辑。内部仅包含顶层装配入口 `agent.ts`、默认执行容器 `runtime.ts`（`DefaultAgentRuntime`）与子目录 `contract/`、`event/`、`context/`、`producer/`、`consumer/`、`shared/`、`type/`，保证同级子目录无横向引用。
- **`src/session/`（交互式多轮会话编排层）**：平级于 `core/` 的多轮对话编排器，组合持有 `AgentRuntime`，实现 5 态显式状态机、FIFO 串行队列、`followUp/steer/interrupt` 分流并向开放事件总线注册 `session.started` / `session.ended`。
- **`src/workflow/`（极简 DAG 工作流编排层）**：平级于 `core/` 与 `session/` 的有向无环图编排器，提供拓扑/环路校验、动态并发调度、条件边/菱形汇合、`createAgentNode()`（直连 `AgentRuntime`，零依赖 `src/session/`）与 `workflow.*` 扩展事件。
- **`src/models/`（独立模型与供应商接入层）**：平级于 `core/` 的外围模型层（`BaseProvider` / `BaseModel`、云端 `models.dev` 实时目录、本地 `oMLX`/`Ollama`/OpenAI 兼容探测与 `ModelRegistry`），仅依赖 `src/core/contract/` 与 `src/core/shared/paths.ts`。
- **`src/features/`（可插拔特性层）**：上层业务扩展插件目录（如 `src/features/logger/`、`src/features/skill/`、`src/features/checklist/`），全部面向 `src/core/contract/` 编程，整目录删掉后 Core 零改动可编译运行。
- **`src/index.ts` / `src/tui/`（CLI 与 TUI 外壳）**：最外层应用入口，负责拼装 `src/session/`、`src/models/` 与 `src/features/` 并加载 `skills/` 目录。

### 2.2 全局契约放 `src/core/contract/`，局部类型放同目录 `type/`
- **全局跨层契约（`src/core/contract/`）**：所有跨层、跨场景通用的核心抽象接口与公共类型统一放 `src/core/contract/`（含架构规范文档 `src/core/contract/README.md` 与聚合入口 `src/core/contract/index.ts`），零运行时代码、零外部实现依赖。
- **局部实现类型（`<module>/type/`）**：仅属于某个具体实现的构造配置或内部协议类型放到同级目录的 `type/` 文件夹下（如 `src/core/type/`、`src/core/event/type/`、`src/core/context/type/`、`src/core/producer/type/`、`src/core/consumer/type/`、`src/core/consumer/sandbox/type/`、`src/session/type/`、`src/workflow/type/`、`src/features/skill/type/`、`base/type/`）。
- 契约与 `type/` 目录下均只放纯类型声明，不放运行时函数实现；引用类型时统一使用 `import type { ... }`。

### 2.3 四层契约解耦与可插拔特性（事件源 / 原材料 / 生产 / 消费 + Features）
- 详细架构、闭环时序、契约不变式与多场景扩展指南见 `src/core/contract/README.md`。
- `src/core/event/`（事件源层）：定义 7 个纯内核领域事件 Zod Schema（`schema.ts`）与开放式 `InMemoryEventBus`（`bus.ts`，支持 `registerEventValidator` 动态注册外层 `session.*` / `workflow.*` 扩展事件），支持 `await emit` 同步屏障与按类型订阅，仅向内依赖 `src/core/contract/`。
- `src/core/context/`（原材料层）：实现 `AgentContext`（`snippet-context.ts`、`frozen-prefix-context.ts`、`code-mode.ts`），仅订阅纯内核事件（零 `session` 依赖），将指令、消息、轮次与通用 `BlockSnippet` 聚合为 `ContextSnippet[]`，在 `prepare()` 时按 `instruction` / `timeline` 槽位投影渲染，仅向内依赖 `src/core/contract/`。
- `src/core/producer/`（生产层）：实现 `AgentProducer` 与 `CompactionProducer`，内置单次 ReAct 小循环、单步流式推理与指标汇总，订阅 `tool.completed` 统计并向总线发射 `model.step.completed` / `run.completed`，仅向内依赖 `src/core/contract/`。
- `src/core/runtime.ts` & `src/core/agent.ts`（执行容器与单次装配）：`DefaultAgentRuntime`（`createAgentRuntime()`）统一组装四层内核、高水位自动压缩与全部 `features`（含静默水合），提供 `run()` / `compact()` / `close()` 供 `src/session/`、`src/workflow/` 或单次 `runAgent()` 直接组合持有。
- `src/session/`（会话编排层）：组合持有 `AgentRuntime`，实现 `AgentSession`（`agent-session.ts`），维护 5 态显式状态机与 FIFO 串行队列、支持 `followUp/steer/interrupt` 投递分流，并注册发射 `session.started` / `session.ended`。
- `src/workflow/`（DAG 工作流编排层）：提供 `DagWorkflow` / `runDagWorkflow` / `validateDagGraph` 与直连 `AgentRuntime` 的 `createAgentNode()`，注册发射 `workflow.*` 扩展事件，零依赖 `src/session/`。
- `src/core/consumer/`（消费层）：实现 `StreamConsumer`，承接一切由模型输出驱动的副作用（终端展示 `console.ts`、组合广播 `composite.ts`、工具调用 `tool-call.ts`、`run_js` 代码执行 `run-js.ts` 及隔离沙箱 `sandbox/`），通过 `EventEmitter` 发射 `tool.completed` 领域事件，仅向内依赖 `src/core/contract/`（沙箱桥接可引用 `src/core/shared/tools.ts`）。
- `src/core/shared/`（Core 基础共享设施）：放置被多个模块或装配入口共用的无状态基础设施（`feature-host.ts`、`tools.ts`、`paths.ts`、`metrics.ts`），仅依赖 `src/core/contract/`。
- 四层及 `src/features/*`、`src/session/`、`src/workflow/` 之间**严格零横向依赖**；装配入口（`src/core/agent.ts`、`src/session/index.ts`、`src/workflow/agent-node.ts`、`base/agent.ts`）负责拼装内核与 `features` 并在 `finally` 中统一 `close()` 释放。

### 2.4 定义类文件（工具原语、共享方法、模型配置等）
- 如 `src/core/shared/*` 及 `src/core/{event,context,consumer}/`、`src/features/*` 下的实现文件。
- 允许在一个文件内并排声明和导出多个函数、类或常量。
- **跨文件共享函数抽离**：被 2 个及以上文件共同引用的函数，单独抽到定义类/工具类文件中导出（不挂在流程类文件上）。

### 2.5 流程类文件（生产循环、沙箱 Worker/Runner、装配与 CLI 入口、对比脚本等）
- 如 `src/core/producer/agent-loop.ts`、`src/core/agent.ts`、`src/core/consumer/sandbox/worker.ts`、`src/core/consumer/sandbox/runner.ts`、`src/index.ts`、`base/agent.ts`、`base/compare.ts`。
- **唯一主入口置顶**：必须有一个明确的**主函数**放在 `import` 之后的最上方，并在主函数注释里写清主流程链路；若是有状态的流程类（如 `QuickJsRunner`），则只把极少数核心 `public` 入口方法（如 `run` / `close`）排在类最上方。
- **辅助步骤自顶向下**：文件内其余辅助函数/私有方法**不对外导出**，均由主函数直接或间接调用，并按调用顺序自顶向下排列；单个函数尽量短小平铺，不搞 `XXXYYY` 式链式命名。
- **调用深度约束**：单文件内从主函数出发的内部调用深度**建议控制在 2 层以内，最多不超过 3 层**；超过 3 层时优先拍平薄中转函数或拆出独立模块。
- **排版与空行规范**：函数内部按逻辑阶段（守卫校验 → 准备/执行 → 状态更新 → 返回）使用**单个空行**分段，保持每段约 2~6 行的呼吸感；尽量少写多层嵌套三元或条件展开对象等过密单行语法。

## 3. 架构与验证约定

- **单工具调度原则**：模型侧仅注册 `run_js`，工具编排（并发 `Promise.all`、顺序依赖、过滤聚合）交由模型脚本完成；宿主侧负责白名单、参数校验、超时/内存/输出截断与进程组清理。
- **CLI 输出约定**：给机器/管道消费的主输出走 `stdout`（`console.log`），运行统计与诊断信息走 `stderr`（`console.error`）。
- **提交前必须验证**：
  ```sh
  npm run typecheck
  npm test
  ```
