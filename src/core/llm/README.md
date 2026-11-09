# core/llm

## 职责

本模块有两部分：

- **LLM 协议类型**：session 使用的消息、工具、调用配置、错误和流记录类型，
  与具体服务商无关。
- **DeepSeek 客户端**：`deepseek.ts` 把内部消息格式转换成
  DeepSeek/OpenAI-compatible `/chat/completions` 请求，解析 assistant 文本
  和 tool calls；一次调用只发一个非流式请求，供 `core/agent-loop` 使用。

## 文件

- `index.ts`：本项目组合文件，只汇总 session 需要的协议类型和
  `callConfigEquals`。
- `brand.ts`：`MessageId`、`ToolCallId`、`ProviderRequestId`、
  `ReasoningEffortId` 等品牌 ID。
- `message.ts`：消息来源、角色和 `Message` 类型。
- `types.ts`：内容块、结束原因、Token 用量、流块、工具声明和工具历史。
- `call-config.ts`：`LlmCallConfig`、适配器默认值和 `callConfigEquals`。
- `assistant-stream.ts`：只保留 `AssistantStreamRecord` 类型。
- `deepseek.ts`：自写的非流式 DeepSeek 客户端。

## 对外接口

协议类型从 `index.ts` 导出，session 主要使用：

- `Message`、`AssistantMessage`、`DeveloperMessage`、`SystemMessage`、
  `ToolResultMessage`、`UserMessage`
- `ToolSchema`、`ToolHistory`
- `LlmCallConfig`、`LlmCallConfigAdapterDefaults`、`callConfigEquals`
- `LlmFailure`、`TokenUsage`、`SystemPromptUpdate`、`AssistantStreamRecord`

`deepseek.ts` 对外提供：

- `chatCompletion(options): Promise<ChatResult>`
- 类型 `ToolCall`、`ChatMessage`、`ChatTool`、`ChatOptions`、`ChatResult`
- `DeepSeekError`：请求失败时抛出，可携带 HTTP 状态码。

## 依赖的本项目模块

- 协议文件只 import `../support/brand.ts` 和同目录类型文件。
- `deepseek.ts` 不 import 任何本项目模块，直接使用全局 `fetch` 和
  `AbortSignal`。

## 上游对照

- `brand.ts`、`message.ts`、`types.ts`、`call-config.ts`、
  `assistant-stream.ts` 来源为 `deepseek-ai/deepseek-harness`
  `packages/llm/llm/src/` @ `dsh-v0.2.2-rc.1`，许可证 MIT。
- 只复制 session 编译所需的部分：
  - `message.ts` 未复制消息构造和冻结实现；
  - `types.ts` 未复制 image/file 块、Provider/路由元数据和
    `GenerateOptions`；
  - `call-config.ts` 未复制 `GenerateOptions` 标记和 `ConfigureCall`；
  - `assistant-stream.ts` 未复制流式装配和读取实现。
- 未复制上游 `packages/llm/llm/src/index.ts` 的运行时 `LlmRuntime`，也未
  接入 DeepSeek Provider 或其他 LLM 包。
- `deepseek.ts` 是自写精简客户端，不是上游代码；只支持非流式 chat
  completions，120 秒超时，没有多模型路由。

## 当前边界

- 协议类型目前只服务 session 的编译和类型约束，没有运行时 Provider、
  流式接口或工具循环接线。
- 后续需要流式、模型路由或附件时，再按上游补齐对应模块。
