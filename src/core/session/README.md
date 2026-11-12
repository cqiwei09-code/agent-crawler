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
- `index.ts` 通过 `ctx.inject(['typert'], ...)` 注册可选的 typert lookup。
  本项目没有 `ctx.typert` 服务，因此该回调不运行，session 其余功能正常。
- 未新增 `src/core/brand`，未使用 stub。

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
  的 session；`session-projection` 和 `session-persistence` 仍未接入。
- 本项目适配：会话生命周期由 loop 的 `prepare + enter + announce` 手动
  管理，结束时 detach；没有持久化后端。
