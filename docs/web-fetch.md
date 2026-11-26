# Web Fetch 工具设计

> 当前实现：抓取能力拆成 `ctx.webFetch`、DeepSeek Fetch / HTTP provider 和
> `web_fetch` 工具；provider 选择与 fallback 由
> [src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明。

## 1. 目标

提供一个面向模型的 `web_fetch` 工具，把候选 URL 变成可阅读的正文。provider
与工具分离：

```text
ctx.webFetch  → provider 注册、选择和 fallback
web_fetch     → 参数校验、调用 ctx.webFetch、裁剪和格式化结果
```

当前标准 preset 使用 DeepSeek Fetch 作为主 provider，直接 HTTP 抓取作为可重试
错误的 fallback。DeepSeek 同时提供 Search 与 Fetch 接口，见
[DeepSeek 工具 API](https://api-docs.deepseek.com/zh-cn/guides/search/)。

设计要求：

- 使用统一的 `FetchBackend` 接口；
- 工具名和参数不随后端变化；
- 保留继续增加抓取后端的能力；
- 主后端遇到可重试错误时，可自动切到另一个后端；
- 不把厂商字段原样暴露给模型；
- Core 的 `ctx.tools` 注册表和 Agent Loop 不需要修改。

## 2. 为什么放在 plugins

`src/core/tools/registry.ts` 只负责工具注册、schema 投影和执行；抓取的请求、
鉴权、响应映射和 fallback 属于具体能力，不放进 Core。

Web Fetch 包含以下独立职责：

- DeepSeek Fetch 请求/响应；
- 直接 HTTP 下载、HTML 转文本和错误诊断；
- 后端选择和组合；
- 错误分类与 fallback；
- 单元测试和独立文档。

因此实现放在 `src/plugins/web-fetch/`。旧的单文件
`src/tools/web-fetch.ts` 已删除。

## 3. 目录

```text
src/plugins/web-fetch/
├── README.md              # 使用方式和配置
├── service.ts             # ctx.webFetch：provider 注册、选择和 fallback
├── tool.ts                # 注册 web_fetch
├── types.ts               # FetchBackend / FetchRequest / FetchResult / FetchError
├── fallback.ts            # 可重试错误时切换 provider
└── backends/
    ├── deepseek.ts        # DeepSeek Fetch provider 插件
    └── http.ts            # 直接 HTTP 抓取 provider 插件
```

测试放在 `test/web-fetch.test.ts`。

### 3.1 运行时架构

```mermaid
flowchart LR
    AL[AgentLoop] -->|schemas / execute| TR[ToolRegistry]
    TR -->|找到 web_fetch| WT[web-fetch/tool.ts]
    WT -->|抓取请求| WF[ctx.webFetch]
    WF -->|主 provider| D[DeepSeek Fetch]
    WF -->|可重试错误| H[直接 HTTP]
    D -->|title / markdown| FR[FetchResult]
    H -->|title / text| FR
    FR --> WT
    WT -->|文本结果| TR
    TR -->|tool result| AL
    AL -->|append tool/result| SS[(Session)]
```

阅读方式：

- `ToolRegistry` 只负责注册和转发，不认识具体抓取服务商。
- `web-fetch/tool.ts` 负责参数校验、内容裁剪和结果格式化。
- `ctx.webFetch` 负责 provider 选择和 fallback。
- fallback 只在主 provider 失败且错误可重试时发生；不会同时请求两个 provider。

### 3.2 模块依赖

```text
web-fetch/tool.ts
└── ctx.webFetch（通过 Cordis 注入）

web-fetch/service.ts
├── ./fallback.ts
├── ./types.ts
└── 不 import 具体 provider

web-fetch/backends/deepseek.ts
├── ./types.ts
└── fetch(/v1/tools/fetch)

web-fetch/backends/http.ts
├── ./types.ts
└── fetch(目标页面)
```

`web-fetch` 不 import `src/core` 的工具实现；`core/tools` 也不 import
`web-fetch`。模块映射由 `src/app/preset-resolver.ts` 提供。

## 4. 后端接口

`types.ts` 定义统一协议：

```ts
export interface FetchRequest {
  url: string
  signal?: AbortSignal
}

export interface FetchResult {
  url: string
  title: string
  content: string
}

export interface FetchBackend {
  readonly name: string
  fetch(request: FetchRequest): Promise<FetchResult>
}

export class FetchError extends Error {
  readonly status: number | undefined
  readonly retryable: boolean
}
```

`url` 是后端能确认的最终 URL：HTTP 后端返回重定向后的地址，DeepSeek Fetch
返回请求 URL。`content` 是后端自己的正文格式：DeepSeek 返回 Markdown，HTTP
后端返回去掉标签的纯文本。

## 5. DeepSeek Fetch 映射

### 5.1 请求

```json
{
  "url": "https://example.com/article"
}
```

请求 URL 由：

```text
DEEPSEEK_BASE_URL + /v1/tools/fetch
```

组成，默认 `https://api.deepseek.com/v1/tools/fetch`。鉴权使用
`Authorization: Bearer <DEEPSEEK_API_KEY>`。

DeepSeek 对 `url` 的约束：

- 长度不超过 8192；
- 必须是带 host 的 HTTP/HTTPS URL；
- 不能携带用户名或密码。

后端在发请求前检查以上约束；工具层也会拒绝非 http(s) 和带凭据的 URL。

### 5.2 响应

```json
{
  "title": "Example article",
  "content": "# Example article\n\nArticle content."
}
```

映射规则：

- `title` → `title`，缺失时为空字符串；
- `content` → `content`，页面正文 Markdown；
- 响应不包含最终 URL，`url` 使用规范化后的请求 URL。

DeepSeek 文档说明抓取结果受目标站点可用性和访问策略影响。

## 6. HTTP 后端

`backends/http.ts` 是原来的直接抓取逻辑迁移而来，不依赖第三方 API：

- 只接受 http(s) URL；
- 下载上限默认 2 MiB，可通过 `maxBytes` 配置；
- 超时 20 秒；
- HTML 去掉 `script/style` 等噪声后转成纯文本，并提取 `<title>`；
- 非 HTML 的文本/JSON/XML 原样返回；
- 非 2xx 响应会识别反爬/JavaScript 挑战页并写进错误信息；
- 网络错误、超时、`408`、`429`、`5xx` 标记为可重试。

它作为标准 preset 的 fallback：当 DeepSeek Fetch 返回可重试错误时，再尝试
直接抓取同一 URL。两个后端都是只读请求。

## 7. 工具定义与返回格式

```ts
{
  name: 'web_fetch',
  description: 'Fetch one web page and return its readable text, with the final URL and title. Use on pages found by web_search.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      max_chars: { type: 'integer', minimum: 500, maximum: 20000 },
    },
    required: ['url'],
    additionalProperties: false,
  },
}
```

- `url`：必填，绝对 http(s) URL，不能带用户名/密码；
- `max_chars`：输出正文上限，默认 6000，最小 500，最大 20000。

返回格式：

```text
URL: https://example.com/article
Title: Example article

正文……
```

正文超过 `max_chars` 时截断并追加：

```text
[text truncated at 6000 chars]
```

## 8. 配置

provider 选择与 fallback 由
[src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明：

```yaml
- id: web-fetch-service
  name: web-fetch-service
  config:
    provider: deepseek
    fallback: http

- id: web-fetch-deepseek
  name: web-fetch-deepseek
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    baseURLEnv: DEEPSEEK_BASE_URL

- id: web-fetch-http
  name: web-fetch-http

- id: tool-web-fetch
  name: tool-web-fetch
```

规则：

- `provider` 是主抓取 provider；
- `fallback: none` 时不创建备用 provider；
- provider 插件从 `apiKeyEnv` / `baseURLEnv` 指定的环境变量读取配置；
- `web-fetch-http` 不读取密钥；
- 修改 preset 后需要重启 TUI，运行中的会话不会重新读取工具列表。

## 9. 错误与 fallback

DeepSeek Fetch 使用 OpenAI-compatible 错误格式：

```json
{
  "error": {
    "message": "...",
    "type": "invalid_request_error",
    "param": null,
    "code": "invalid_request_error"
  }
}
```

后端把 HTTP/网络错误转换成 `FetchError`，并标记是否可重试：

- `400`：请求参数错误，不可重试；
- `401`：API Key 缺失或无效，不可重试；
- `402`：余额不足，不可重试；
- `403`：安全策略拒绝，不可重试；
- `404`：目标页面没有可提取正文，不可重试；
- `408`、`429`、`5xx`：下游超时、限流或服务端错误，可重试；
- 网络错误、超时：可重试；
- 其他 `4xx`：默认不可重试。

启用 fallback 时：

```text
主后端成功 → 返回主后端结果
主后端可重试失败 → 调用备用后端一次
主后端不可重试失败 → 直接返回错误
备用后端失败 → 返回备用后端错误
```

当前不实现自动重试、退避、熔断或多级 fallback 链。

## 10. 测试

`test/web-fetch.test.ts` 使用本地 HTTP 服务，不访问真实 API：

- DeepSeek Fetch 的 Authorization、路径和 body 正确；
- DeepSeek `title` / `content` 映射和 `max_chars` 截断正确；
- DeepSeek 可重试失败后切到 HTTP 后端；
- DeepSeek 不可重试失败（如 404）不触发 fallback；
- `FallbackFetchBackend` 不处理不可重试错误；
- HTTP 后端提取 HTML 标题和正文，忽略 script/style；
- 非 http(s)、非法 URL、带凭据 URL 会被工具层拒绝。

此外保留两个真实站点 smoke test：百度首页的标题/正文提取，以及 ncat1 的
反爬挑战页识别。真实 DeepSeek Fetch 只做手动 smoke test，避免网络和计费
影响默认测试。

## 11. 暂不做

- 多后端结果聚合；
- 多级 fallback 链、重试次数、退避和熔断；
- 缓存、条件请求（`ETag` / `Last-Modified`）；
- PDF、图片、音视频解析；
- JavaScript 渲染；
- 来源白名单执行；
- 真实 API 的 CI 测试。

## 12. 当前约定

- 当前标准 preset 使用 DeepSeek Fetch 主抓取、直接 HTTP fallback；
- DeepSeek Fetch 与 Search 共用 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`；
- `web_fetch` 接收单个 URL，不做链接跟随或批量抓取；
- 搜索结果仍只作为候选来源；需要正文时由模型调用 `web_fetch`。
