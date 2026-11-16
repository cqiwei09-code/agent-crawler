# core/llm

## 职责

提供与具体服务商无关的 LLM 协议类型、不可变消息构造，以及 `ctx.llm`
服务。具体 provider 适配器由 `src/plugins/providers` 的插件注册。

## 关键文件

- `index.ts`：模块汇总入口。
- `runtime.ts`：`ctx.llm` 服务、`LlmAdapter` / `LlmRequest` /
  `LlmCompletion` / `LlmResult`。
- `message.ts`：消息角色、来源、`Message` 类型和构造/冻结函数。
- `types.ts`：内容块、结束原因、Token 用量和工具声明类型。
- `brand.ts`：消息和工具调用品牌 ID。

## 对外接口

- `ctx.llm.registerAdapter(adapter)`：注册一个 provider 的 `LlmAdapter`；
  每个 provider 名称只能注册一次。
- `ctx.llm.complete(request)`：按 `request.provider` 选择适配器，执行一次
  非流式调用，返回带 `provider`/`model` 来源的 `AssistantMessage`。
- `createSystemMessage`、`createUserMessage`、`createToolResultMessage`：
  返回冻结且带新 ID 的消息。
- 协议类型：`Message`、`ContentBlock`、`ToolCallBlock`、`ToolSchema`、
  `TokenUsage`、`ToolCallId` 等。

## 依赖关系

```text
core/agent-loop
└── ctx.llm.complete / create*Message
    └── core/llm/runtime
        └── adapter
            └── src/plugins/providers/{deepseek,seed}
                └── fetch

core/session
└── [类型] core/llm
```

- `runtime.ts` 只依赖 Cordis、本地 `message.ts` 和 `types.ts`。
- 具体 provider 插件依赖 `ctx.llm`，不依赖 session、agent 或具体工具。
- 协议文件依赖 `core/support/brand.ts` 和 `core/support/values.ts`。

## 上游来源

`brand.ts`、`message.ts`、`types.ts` 来源为
`deepseek-ai/deepseek-harness` `packages/llm/llm/src/` @ `dsh-v0.2.2-rc.1`，
许可证 MIT。

本项目适配：

- `message.ts` 增加上游不可变消息构造，ID 改用 Node `crypto.randomUUID`，
  brand/deepFreeze 使用本地 `core/support`。
- `types.ts` 只保留 session 和闭环需要的块，不含 image/file、附件和
  `GenerateOptions`。
- 未复制上游 `LlmRuntime` 的路由、重试、流式装配和请求瀑布。
- 具体 provider 适配器由 `src/plugins/providers` 自写，不属于 Core 代码。

## 当前边界

非流式；没有 Provider 重试、请求并发控制、流式输出、reasoning 内容的
wire 映射或模型能力发现。缺少 API Key 时由 provider 插件报告。
