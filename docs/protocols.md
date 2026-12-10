# 模型协议适配

三个协议共用同一套 provider-neutral 消息词汇（`core/llm/types.ts`），
适配器只负责把消息翻译成各家的线上格式。Agent Loop、Session 和工具层
不感知协议差异。

## 1. 接口

```ts
interface LlmAdapter {
  readonly provider: string
  complete(request: LlmRequest): Promise<LlmCompletion>
}
```

## 2. 三个适配器

| 适配器 | 端点 | 协议要点 |
| --- | --- | --- |
| `openai-compatible.ts` | `POST /chat/completions` | `messages` + `role`；工具是 `tool_calls` / `tool` 消息 |
| `openai-responses.ts` | `POST /responses` | `input` 条目；`function_call` / `function_call_output` |
| `gemini.ts` | `POST /v1beta/models/{m}:generateContent` | `contents` + `parts`；角色是 `user` / `model` |

## 3. 关键差异对照

| 概念 | Chat Completions | Responses API | Gemini |
| --- | --- | --- | --- |
| 历史载体 | `messages` | `input` | `contents` |
| 助手角色 | `assistant` | `assistant` | `model` |
| 文本 | `content: string` | `output_text` part | `{ text }` part |
| 工具声明 | `tools[].function` | `tools[]` 平铺 | `functionDeclarations` |
| 工具调用 | `tool_calls[]` | `function_call` 条目 | `functionCall` part |
| 工具结果 | `role: tool` 消息 | `function_call_output` | `functionResponse` |
| 系统提示 | `role: system` 消息 | `role: system` 条目 | `systemInstruction` |
| 图片 | `image_url` data URL | `input_image` data URL | `inlineData` + 裸 base64 |
| 用量字段 | `prompt/completion_tokens` | `input/output_tokens` | `promptTokenCount` |

## 4. 工具返回的图片

三家的 tool 结果都只接受文本，所以工具返回的图片统一附在**该轮所有 tool
结果之后**的一条 user 消息里。Chat Completions 和 Responses 用 data URL，
Gemini 用 `inlineData` 加裸 base64。

## 5. 选择路由

`LLM_PROVIDER` 决定用哪个适配器：

```sh
LLM_PROVIDER=deepseek            # 默认
LLM_PROVIDER=seed
LLM_PROVIDER=openai-responses
LLM_PROVIDER=gemini
```

Responses 和 Gemini 是可选插件：只有对应密钥存在时才挂载。

## 6. 暂不做

- 流式响应；
- 各家的结构化输出（JSON schema 强制）；
- Gemini 的 `thought` 推理字段；
- Responses 的 `previous_response_id` 会话复用。
