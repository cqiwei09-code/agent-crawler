# core/scope

## 职责

提供按作用域隔离的注册原语：把一个不透明 scope key 附加到 Cordis context，
并构造带作用域过滤的事件载体。它是库，不注册 `ctx.*` 服务。

## 文件

- `index.ts`：scope key、父子链、`createScope()`、`scopeTarget()`、
  `scopeOf()`、载体判定与 `ScopeParentBinding`。

## 对外接口

- `createScope(ctx, key, options?)`：返回 scoped `ctx`、`rawDispose` 和
  `dispose()`。
- `bindScopeParent()` / `scopeParentOf()` / `scopeChainOf()`：维护 scope 链。
- `scopeTarget()` / `isScopeCarrier()` / `carrierKeyOf()`：事件路由载体。

## 依赖

- `@deepseek-ai/cordis`：`Context`、`Fiber`、`Context.filter`、`ctx.plugin`、
  `fiber.ctx.extend`、`ctx.effect`、`fiber.dispose`、`fiber.inertia`。
- 项目内不依赖其他模块；当前被 `core/session` import。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness` `packages/core/scope/src/index.ts`
  @ `dsh-v0.2.2-rc.1`。
- `index.ts` 按上游原样复制，仅增加文件头来源标记；无调用方的 `store.ts`
  已删除。
- 上游 `@module @deepseek-ai/dsh-scope` 标记保留，便于后续对照和瘦身审查。

## 当前状态

第一阶段骨架已就位，当前由 `core/session` 使用 `scopeOf` / `scopeTarget`
做事件路由判定。最小闭环没有创建 scoped context，也没有让 `ctx.tools` 或
`ctx.agentLoop` 使用 scope。
