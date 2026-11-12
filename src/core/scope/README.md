# core/scope

## 职责

提供按作用域隔离的注册原语：把一个不透明 scope key 附加到 Cordis context，
构造带作用域过滤的事件载体，并提供按 scope 分层、随 `ctx.effect()` 释放的
插入有序存储。它是库，不注册 `ctx.*` 服务。

## 文件

- `index.ts`：scope key、父子链、`createScope()`、`scopeTarget()`、
  `scopeOf()`、载体判定与 `ScopeParentBinding`。
- `store.ts`：`NamedEntries`、`AnonymousEntries`、`ScopedLayers`，供
  session、tools、agent 等注册表复用。

## 对外接口

- `createScope(ctx, key, options?)`：返回 scoped `ctx`、`rawDispose` 和
  `dispose()`。
- `bindScopeParent()` / `scopeParentOf()` / `scopeChainOf()`：维护 scope 链。
- `scopeTarget()` / `isScopeCarrier()` / `carrierKeyOf()`：事件路由载体。
- `ScopedLayers` / `NamedEntries` / `AnonymousEntries`：分层注册存储。

## 依赖

- `@deepseek-ai/cordis`：`Context`、`Fiber`、`Context.filter`、`ctx.plugin`、
  `fiber.ctx.extend`、`ctx.effect`、`fiber.dispose`、`fiber.inertia`。
- 项目内不依赖其他模块；当前被 `core/session` import。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness` `packages/core/scope/src/{index,store}.ts`
  @ `dsh-v0.2.2-rc.1`。
- 代码按上游原样复制，仅增加文件头来源标记；未提前删减任何函数、类型或注释。
- 上游 `@module @deepseek-ai/dsh-scope` 标记保留，便于后续对照和瘦身审查。

## 当前状态

第一阶段骨架已就位，当前由 `core/session` 使用 `scopeOf` / `scopeTarget`
做事件路由判定。最小闭环没有创建 scoped context，也没有让 `ctx.tools` 或
`ctx.agentLoop` 使用 scope 分层。
