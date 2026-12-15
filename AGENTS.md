# myHelperCore 开发规范

本仓库是极简 Code-Mode Agent Core：对大模型只暴露唯一的 `run_js` 工具，在独立 `Worker` 线程的 QuickJS (WASM) 沙箱中执行脚本，并通过主线程桥接调用宿主工具。

## 1. 注释规范

- **所有函数、类、类方法、接口（`interface`）、类型别名（`type`）都必须有简洁清晰的中文注释**（优先使用 `/** ... */` JSDoc 格式，一句话讲清职责与边界）。
- **字段注释**：含义自解释的普通字段（如 `name`、`cwd`、`code`）可以不写注释；语义不直观、有单位/索引约定或特殊约束的**复杂字段**（如 1-indexed、字节/秒单位、含缓存/未执行尝试等）最好补上简短注释。
- **函数内段落小标题**：在偏长函数中，若空行后紧跟一段 3~8 行且意图不够直白的逻辑块，在段首加一句极简**意图小标题**（说清“这一段在干什么/为什么”）；短函数（≤8 行）、守卫检查、简单 `return` 等一眼自解释的段落只用空行分隔，**不写复述语法的废话注释**。

## 2. 目录与文件组织规范

### 2.1 全局契约放 `src/contract/`，局部类型放同目录 `type/`
- **全局跨层契约（`src/contract/`）**：所有跨层、跨场景通用的核心抽象接口与公共类型统一放 `src/contract/`（含架构规范文档 `src/contract/README.md` 与聚合入口 `src/contract/index.ts`），零运行时代码、零外部实现依赖。
- **局部实现类型（`<module>/type/`）**：仅属于某个具体实现的构造配置或内部协议类型放到同级目录的 `type/` 文件夹下（如 `src/event/type/`、`src/context/type/`、`src/producer/type/`、`src/consumer/type/`、`src/consumer/sandbox/type/`、`src/skill/type/`、`base/type/`）。
- 契约与 `type/` 目录下均只放纯类型声明，不放运行时函数实现；引用类型时统一使用 `import type { ... }`。

### 2.2 四层契约解耦与可插拔特性（事件源 / 原材料 / 生产 / 消费 + Feature）
- 详细架构、闭环时序、契约不变式与多场景扩展指南见 `src/contract/README.md`。
- `src/event/`（事件源层）：定义通用领域事件 Zod Schema（`schema.ts`）与 `InMemoryEventBus`（`bus.ts`），支持 `await emit` 同步屏障与按类型订阅，仅向内依赖 `src/contract/`。
- `src/context/`（原材料层）：实现 `AgentContext`（`snippet-context.ts`、`code-mode.ts`），主动 `attach(eventSource)` 订阅领域事件并聚合为 `ContextSnippet[]`（含指令、消息、轮次与通用 `BlockSnippet`），在 `prepare()` 时按 `instruction` / `timeline` 槽位投影渲染，仅向内依赖 `src/contract/`。
- `src/producer/`（生产层）：实现 `AgentProducer`，内置完整多轮 `AgentLoop`、单步流式推理与指标汇总，订阅 `tool.completed` 统计并向总线发射 `model.step.completed` / `session.ended`，仅向内依赖 `src/contract/`。
- `src/consumer/`（消费层）：实现 `StreamConsumer`，承接一切由模型输出驱动的副作用（终端展示 `console.ts`、组合广播 `composite.ts`、工具调用 `tool-call.ts`、`run_js` 代码执行 `run-js.ts` 及隔离沙箱 `sandbox/`），通过 `EventEmitter` 发射 `tool.completed` 领域事件，仅向内依赖 `src/contract/`。
- 独立特性模块（如 `src/skill/`）：面向 `AgentFeature` 契约编程，借助通用事件（`snippet.upserted` / `snippet.removed`）与 `DomainToolSpec` 完成上下文注入与动态工具扩展；Core 严禁硬编码具体上层特性。
- 四层及独立特性目录之间**严格零横向依赖**；顶层装配入口（`src/agent.ts`、`base/agent.ts` 或未来新场景入口）负责拼装四层与 `features` 并在 `finally` 中统一 `flush` / `close` / 逆序解绑收尾。

### 2.3 定义类文件（工具原语、共享方法、模型配置等）
- 如 `src/tools.ts`、`src/metrics.ts`、`src/feature.ts`、`src/model.ts` 及 `src/event/`、`src/context/`、`src/consumer/`、`src/skill/` 下的实现文件。
- 允许在一个文件内并排声明和导出多个函数、类或常量。
- **跨文件共享函数抽离**：被 2 个及以上文件共同引用的函数，单独抽到定义类/工具类文件中导出（不挂在流程类文件上）。

### 2.4 流程类文件（生产循环、沙箱 Worker/Runner、装配与 CLI 入口、对比脚本等）
- 如 `src/producer/agent-loop.ts`、`src/agent.ts`、`src/consumer/sandbox/worker.ts`、`src/consumer/sandbox/runner.ts`、`src/index.ts`、`base/agent.ts`、`base/compare.ts`。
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
