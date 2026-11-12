# core/agent

## 职责

提供用户入口 `ctx.agent`：保存 provider/model 路由，校验主题，然后把运行
委托给 `ctx.agentLoop`。

## 关键文件

- `index.ts`：`AgentService`、`Config`。

## 对外接口

- `ctx.agent.status()`：一行 provider/model 状态。
- `ctx.agent.run(topic, options)`：返回最终回答；`options` 支持 `signal`、
  `onToolCall`、`onToolResult`。
- `Config`：`provider?`（默认 `deepseek`）、`model?`（默认
  `deepseek-flash`）。
- 重新导出 `RunOptions`。

## 依赖关系

```text
src/main.ts
└── ctx.agent.run()
    └── ctx.agentLoop.run()

core/agent
└── [service] core/agent-loop
```

`static inject = ['agentLoop']`；不直接 import session、llm、tools 或具体
服务商。

## 上游来源

参考 `deepseek-ai/deepseek-harness` `packages/core/agent/src/index.ts`
@ `dsh-v0.2.2-rc.1`，许可证 MIT。本项目是自写小服务，不是上游代码。

本项目适配：

- 不实现 AgentRegistry、AgentFactory、AgentHandle、inbox 和生命周期管理。
- 每次 `run()` 由 `agent-loop` 创建并释放一个独立 session。
