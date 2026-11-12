# core/session

## 职责

事件溯源会话服务：维护只追加的 session 事件日志、内存中的会话存储，以及
从日志派生的 LLM 消息历史。它注册为 Cordis 服务 `ctx.sessions`；持久化本身
留给订阅 `session/event` 的插件。

## 文件

- `index.ts`：`SessionStore`（`ctx.sessions`）、`Session`、事件追加与派生。
- `types.ts`：Session/事件/ID/请求头等公共类型与 Cordis 模块增强。
- `surface.ts`：从事件日志折叠出消息序列。
- `request-header.ts`：重建请求头并比较 header。
- `tool-history.ts`：从历史事件重建工具定义。
- `repair.ts`：失败或中断后的 tool-result 修复。
- `fork.ts`：按事件前缀构建 fork seed。
- `preparation.ts`：未发布 Session 的生命周期。
- `seq-ranges.ts`：JSONL 序列号区间编码。
- `known-event-types.ts`：生成的已知事件类型目录。

## 对外接口

- `ctx.sessions`：`SessionStore`，负责 create/prepare/enter/announce/get/list。
- `Session`：事件追加、日志读取、消息历史与 surface 派生。
- `SessionPreparation`、`buildForkSeed`、`foldSurface`、`foldRequestHeader`、
  `ToolCallRecovery` 等辅助导出。

## 依赖状态

- 已满足：`@deepseek-ai/cordis`、项目本地 `src/core/scope`（上游
  `@deepseek-ai/dsh-scope` 改为本地 `../scope/index.ts`）、项目本地
  `src/core/support/brand.ts`（上游 `@deepseek-ai/dsh-brand` 改为本地
  `../support/brand.ts`）、项目本地 `src/core/support/values.ts`（上游
  `@deepseek-ai/dsh-util-values` 改为本地 `../support/values.ts`）、项目本地
  `src/core/support/typert-protocol.ts`（上游
  `@deepseek-ai/dsh-typert-protocol` 改为本地类型与模块增强）、项目本地
  `src/core/llm/index.ts`（上游 `@deepseek-ai/dsh-llm` 的消息、工具、调用
  配置、错误和流记录类型改为本地协议子集）。
- 编译依赖已全部满足；`pnpm typecheck` 通过。
- `typert-protocol` 是编译期类型依赖，当前没有运行时接入；详见下节。
- 未新增 `src/core/brand`，未使用 stub。

## typert-protocol 关系

- **类型用途**：`index.ts` 通过 `TypertLookupMap` 声明 `session` 的
  Host/wire 为 `Session`/`SessionId`；`types.ts` 通过 `TypertResourceMap`
  声明 `session` 资源，并在 `RemoteErrorDetailsMap` 中声明
  `session/not-found`。`typert-protocol.ts` 的 `Context.typert` 增强为
  `ctx.inject(['typert'], ...)` 中的 `lookups.register()` 提供类型。
- **实际导入关系**：没有运行时 `import`。只有两处编译期引用：
  `index.ts:91-95` 和 `types.ts:562-572` 的 `declare module` 与内联
  `import(...)` 类型查询。
- **当前运行时状态**：`SessionStore` 构造时调用
  `ctx.inject(['typert'], ...)`（`index.ts:1096-1105`）。项目没有注册
  `ctx.typert` 服务，注入 fiber 保持 PENDING，回调不执行，不注册 lookup；
  session 的创建、事件追加和消息派生均不受影响。
- **删除牵连**：不能只删除 `typert-protocol.ts`，否则上述模块增强会失去
  目标模块。需同时移除 `index.ts:91-95`、`index.ts:1096-1105` 和
  `types.ts:562-572`，并同步更新本文件、`src/core/support/README.md`、
  根 `README.md` 与 `docs/module-dependencies.md` 中的相关说明。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness` `packages/core/session/src/*.ts`
  @ `dsh-v0.2.2-rc.1`，许可证 MIT。
- 按上游实现复制；仅将 `@deepseek-ai/dsh-scope`、`@deepseek-ai/dsh-brand`、
  `@deepseek-ai/dsh-util-values`、`@deepseek-ai/dsh-typert-protocol` 和
  `@deepseek-ai/dsh-llm` 的 import / 模块增强适配为本地路径，其余代码未
  删减。
- `src/core/llm` 使用 session 需要的协议子集，并由最小闭环提供非流式
  DeepSeek 适配器。
- 当前已在 `src/main.ts` 注册，并由 `core/agent-loop` 创建和释放每次运行
  的 session。
- 本项目适配：会话生命周期由 loop 的 `prepare + enter + announce` 手动
  管理，结束时 detach；没有持久化后端。
