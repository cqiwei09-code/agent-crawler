# core/session-projection

## 职责

session-projection 的服务定义与驱动注册表：把 Session 事件日志派生的状态
注册成可合并扩展的 projection，并在事件提交后同步推进。

- `SessionProjectionMap`：客户端可见 projection 的合并扩展类型表。
- `ProjectionDefinition`：每个 projection 的 key、状态 schema、初始值、纯
  同步 `apply`、可选 wire view 和 `stateVersion`。
- `SessionProjectionRegistry`：注册为 Cordis 服务 `ctx.sessionProjections`，
  负责订阅 Session 事件、维护每会话水位、提供快照、变更通知和 checkpoint。

## 文件

- `index.ts`：服务定义、`ProjectionDefinition` / `ProjectionHandle` 契约、
  `SessionProjectionRegistry` 及 `ctx.sessionProjections` 模块增强。
- `types.ts`：纯类型出口，包含 `SessionProjectionMap`、summary 排除标记和
  客户端 view 类型辅助。

## 对外接口

- `ctx.sessionProjections`：`SessionProjectionRegistry`。
- `register(definition)`：返回 `ProjectionHandle<S>`，用于 `stateOf(session)`、
  `readerFor(session)` 和 `dispose()`。
- `snapshot(session, keys?)`、`onChanged(listener)`、
  `onEventChanged(listener)`：客户端读取和变更通知。
- `summaryKeys()`、`checkpoint(session)`、`restore(...)`、
  `restoreFloor(...)`、`viewCheckpoint(...)`：summary 与持久化 checkpoint
  读取。
- 类型 `ProjectionDefinition`、`ProjectionHandle`、`ProjectionSnapshot`、
  `ProjectionCheckpoint`、`ProjectionChangeListener` 等。

## 依赖

- `@deepseek-ai/cordis`：`Context`、`Service`、Cordis 模块增强。
- `../session/index.ts`：本地 session 的 `Session`、事件、header、序号与
  偏移量类型/构造函数。
- `zod` 4.4.3：`ProjectionDefinition` 的状态和 wire schema 校验。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness`
  `packages/session/session-projection/src/{index,types}.ts`
  @ `dsh-v0.2.2-rc.1`，许可证 MIT。
- `types.ts` 按上游原样复制，未作改动。
- `index.ts` 仅做以下适配：
  - `@deepseek-ai/dsh-session` 改为本地 `../session/index.ts`；
  - Cordis 的 `FiberState` 是 ambient const enum，本项目开启
    `isolatedModules` 不能访问，因此按上游取值使用数字常量；
  - `zod` 作为直接依赖加入项目。
- 未复制上游 `session-projection-cache`、测试、locale 和 README 内容。

## 当前边界

- 只复制模块源码，尚未在 `src/main.ts` 注册，也没有 projection 定义或调用方。
- 当前 `pnpm typecheck` 通过；未做瘦身。
