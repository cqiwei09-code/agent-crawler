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
  `@deepseek-ai/dsh-typert-protocol` 改为本地类型与模块增强）。
- **缺失，尚未解决**：
  - `@deepseek-ai/dsh-llm`
- `index.ts` 还通过 `ctx.inject(['typert'], ...)` 使用 `ctx.typert` 服务；
  除类型包外，运行时还需要提供该服务的插件。
- 未新增 `src/core/brand`，未使用 stub；其余缺失依赖保留为上游 import，等待
  后续模块搭建时处理。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness` `packages/core/session/src/*.ts`
  @ `dsh-v0.2.2-rc.1`，许可证 MIT。
- 按上游实现复制；仅将 `@deepseek-ai/dsh-scope`、`@deepseek-ai/dsh-brand`、
  `@deepseek-ai/dsh-util-values` 和 `@deepseek-ai/dsh-typert-protocol` 的
  import / 模块增强适配为本地路径，其余代码未删减。
- 当前未接入 `src/main.ts` 或 `src/core/agent`；`pnpm typecheck` 会因上述
  缺失依赖报错。
