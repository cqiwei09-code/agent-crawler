# core/scope

## 职责

提供最小作用域原语：从 Cordis context 读取不透明 scope key，并构造带作用域
过滤的事件载体。它是库，不注册 `ctx.*` 服务。

## 文件

- `index.ts`：scope key、`scopeOf()`、`scopeTarget()` 和 `Scoped` 类型。

## 对外接口

- `ScopeKey` / `Scoped<T>`：scope 标识和路由载体类型。
- `scopeOf(ctx)`：读取 context 上的 scope tag。
- `scopeTarget(base, key)`：保留 base filter 并构造事件路由载体。

## 依赖

- `@deepseek-ai/cordis`：`Context`、`Context.filter`。
- 项目内不依赖其他模块；当前被 `core/session` import。

## 上游对照

- 来源：`deepseek-ai/deepseek-harness` `packages/core/scope/src/index.ts`
  @ `dsh-v0.2.2-rc.1`。
- `index.ts` 按上游实现复制并裁剪到当前使用范围；未使用的 `createScope`、
  父子链和载体判定 API 已删除。
- 上游 `@module @deepseek-ai/dsh-scope` 标记保留，便于后续对照和瘦身审查。

## 当前状态

当前由 `core/session` 使用 `scopeOf` / `scopeTarget` 做事件路由判定。最小闭环
没有创建 scoped context，也没有让 `ctx.tools` 或 `ctx.agentLoop` 使用 scope。
