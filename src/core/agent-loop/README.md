# core/agent-loop

## 职责

提供 `ctx.agentLoop`：一次运行内反复执行“请求模型 → 执行工具 → 结果写回
模型”，直到模型不再请求工具或达到轮次上限。所有消息都写入 session 日志，
每轮再从日志派生模型输入。

## 关键文件

- `index.ts`：`AgentLoop`、`RunOptions`、`AgentLoopRequest`。

## 对外接口

- `ctx.agentLoop.run(question, { provider, model, signal?, onToolCall?,
  onToolResult? })`：返回最终 assistant 文本。
- `MAX_ROUNDS = 8`：未导出的内部上限。

## 一次运行的流程

```text
AgentService.run()
└── AgentLoop.run()
    ├── ctx.systemPrompt.render()
    ├── ctx.tools.schemas()
    ├── ctx.sessions.prepare + enter + announce
    ├── append system/message、user/message、request/header
    └── 循环最多 8 轮
        ├── ctx.llm.complete({ messages: session.deriveMessages() })
        ├── append assistant/message
        ├── 没有 tool-call → 返回文本
        └── 对每个 tool-call
            ├── append tool/call
            ├── ctx.tools.execute()
            ├── append tool/result
            └── 继续下一轮
```

工具失败不会中断运行：错误文本作为 `isError: true` 的 tool result 写回，
模型可以改用其他来源。模型请求失败直接抛给 CLI。运行结束后 detach
session，内存事件随运行释放。

## 依赖关系

```text
core/agent-loop
├── ctx.llm
├── ctx.tools
├── ctx.system-prompt
└── ctx.sessions
    └── 事件、消息派生和会话生命周期
```

`static inject = ['llm', 'tools', 'systemPrompt', 'sessions']`。不 import
具体工具、DeepSeek 客户端或 `core/agent`。

## 上游来源

参考 `deepseek-ai/deepseek-harness` `packages/core/agent-loop/src/agent.ts`
@ `dsh-v0.2.2-rc.1`，许可证 MIT；本项目没有复制其实现。

本项目适配：

- 只保留非流式单轮驱动的最小路径。
- session 事件只写 system/user/assistant/tool call/tool result 和初始
  request header；不写 turn/step 边界、attempt 或流记录。
- 不含 inbox、steer/followup、并行工具、重试、压缩、恢复和 scope。
- `MAX_ROUNDS` 是本项目的简化终止条件。
