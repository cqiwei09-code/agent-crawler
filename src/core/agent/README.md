# core/agent

## 职责

把用户主题变成一次 Agent 运行：读取模型配置、检查输入和 API Key，然后调用
turn loop。它注册为 Cordis 服务 `ctx.agent`。

## 对外接口

- `AgentService`：`status()` 返回一行状态；`run(topic, options)` 返回最终回答。
- `Config`：`model`、`baseURL`、`apiKey`。
- `RunOptions`：`signal`、`onToolCall`、`onToolResult`，从 `agent-loop` 重新导出。
- 扩展 `Context.agent`。

## 依赖的本项目模块

- import `core/agent-loop` 的 `runAgentLoop` 和 `RunOptions`。
- import `core/system-prompt` 的 `SYSTEM_PROMPT`。
- type-import `core/tools/registry`，运行时通过 `this.ctx.tools` 使用注册表。
- `static inject = ['tools']`。

## 对照 DeepSeek Harness

- 参考 `packages/core/agent/src/index.ts`：把 Agent 作为 Cordis 服务暴露。
- 上游还有 `AgentRegistry`、`AgentFactory`、`AgentHandle`、inbox/session 等
  边界；本项目没有实现这些层。

## 本项目的适配

- 这是自写的小服务，不是上游代码。
- 不管理多个 Agent，不保存 session；每次 `run()` 都是一次独立对话。
