# core/agent-loop

## 职责

执行最小模型/工具循环：发送 system 和 user 消息，读取模型返回的 tool calls，
依次执行工具，把结果作为 tool 消息追加，再请求模型；没有 tool call 时返回
最终文本。

## 对外接口

- `runAgentLoop(question, options): Promise<string>`
- `AgentLoopOptions`：API Key、base URL、模型、system prompt、工具集合。
- `RunOptions`：`signal`、`onToolCall`、`onToolResult`。

## 依赖的本项目模块

- import `core/llm/deepseek` 的 `chatCompletion` 和消息类型。
- type-import `core/tools/registry`；只使用 `schemas()` 和 `execute()`。
- 不 import `core/agent`；由 `core/agent` 调用它。

## 对照 DeepSeek Harness

- 参考 `packages/core/agent-loop/src/agent.ts` 的 turn/step 循环，以及
  `packages/core/agent-loop/src/index.ts` 的 AgentLoop 服务职责。
- 上游还依赖 sessions、llm、systemPrompt、sessionProjections 等服务；
  本项目只保留 `llm` 和 `tools` 两个依赖。

## 本项目的适配

- 自写非流式循环，最多 8 轮；工具串行执行；工具异常转成
  `Tool error: ...` 文本回给模型。
- 没有 session、scope、流式输出、并行工具执行或重试策略。
