# core/llm

## 职责

把内部消息格式转换成 DeepSeek/OpenAI-compatible `/chat/completions` 请求，
解析 assistant 文本和 tool calls。一次调用只发一个非流式请求。

## 对外接口

- `chatCompletion(options): Promise<ChatResult>`
- 类型 `ToolCall`、`ChatMessage`、`ChatTool`、`ChatOptions`、`ChatResult`。
- `DeepSeekError`：请求失败时抛出，可携带 HTTP 状态码。

## 依赖的本项目模块

- 不 import 任何本项目模块。
- 直接使用全局 `fetch` 和 `AbortSignal`。

## 对照 DeepSeek Harness

- 参考 `packages/llm/llm-deepseek` 的 DeepSeek 适配器职责，以及
  `packages/llm/llm` 的 LLM 调用边界。
- 上游有 `LlmRuntime`、`prepareCall()`、`stream()` 等抽象和流式接口；
  本项目没有实现。

## 本项目的适配

- 自己写的精简请求/响应适配，不是上游代码。
- 只支持非流式 chat completions，120 秒超时；没有多模型路由。
