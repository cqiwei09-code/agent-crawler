# core/session-persistence

## 职责

可持久化 Session 的抽象接口层：定义 `ctx.sessionPersistence` 服务、
按 Session 打开的存储 handle，以及后端共享的格式校验和错误类型。

- `SessionPersistence`：抽象服务，提供 `create`、`open`、`flush`、`stat`、
  `list`。
- `SessionHandle`：单个 Session 的读写 handle，提供 `read`、`append`、
  `flush`、`close`。
- `storage-contract`：版本检查、事件白名单校验、append 批次的 JSON 快照与
  连续性检查。
- `errors`：找不到、已存在、只读、已关闭、格式不支持、数据损坏等稳定错误。
- `revision`：轻量观察使用的 `SessionPersistenceRevision` 品牌类型。

本模块只有接口和共享校验，不包含具体存储后端。

## 文件

- `index.ts`：`SessionPersistence`、`ctx.sessionPersistence` 模块增强及
  snapshot/options 类型。
- `handle.ts`：`SessionHandle`、`SessionAccess` 和 handle options/result 类型。
- `storage-contract.ts`：后端共享的存储校验函数。
- `errors.ts`：持久化错误和 format refusal 文案。
- `revision.ts`：revision 品牌类型与构造函数。

## 对外接口

- `ctx.sessionPersistence`：`SessionPersistence`。
- `SessionPersistence` 的 `create`、`open`、`flush`、`stat`、`list`。
- `SessionHandle` 的 `read`、`append`、`flush`、`close`。
- `SessionPersistenceSnapshot`、`SessionPersistenceCreateOptions`、
  `SessionInspection`、`SessionStorageMetadata` 等类型。
- `assertContiguous`、`assertStoredId`、`assertVersion`、
  `materializeAppendBatch`、`materializeCreateHeader`、
  `validateStoredEvents`。

## 依赖

- `@deepseek-ai/cordis`：`Context`、`Service` 和模块增强。
- `../session/index.ts`：本地 session 的事件、header、ID、偏移量和格式版本。
- `../support/values.ts`：`snapshotJsonValue`。
- `../support/brand.ts`：`Branded` 类型。
- 不依赖 `llm` 或具体 JSONL 后端。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness`
  `packages/session/session-persistence/src/{index,handle,storage-contract,errors,revision}.ts`
  @ `dsh-v0.2.2-rc.1`，许可证 MIT。
- 五个源码文件均按上游实现复制；仅将 `@deepseek-ai/dsh-session`、
  `@deepseek-ai/dsh-brand`、`@deepseek-ai/dsh-util-values` 的 import 改为本地
  路径，未删减实现。
- 未复制 `session-persistence-jsonl` 后端、测试和 README 内容。

## 当前边界

- 只有抽象服务和共享校验，没有 `SessionPersistence` 的具体实现。
- 尚未在 `src/main.ts` 注册，也没有调用方或 JSONL 后端接线。
- 当前 `pnpm typecheck` 通过；未做瘦身。
