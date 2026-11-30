# Web Fetch 工具设计

> 当前实现：抓取能力拆成 `ctx.webFetch`、DeepSeek Fetch / Tavily Extract /
> Serper Scrape / 直接 HTTP provider，以及 `web_fetch` / `web_fetch_many`
> 工具；provider 选择与 fallback 由
> [src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明。

## 1. 目标

提供面向模型的单页和批量抓取工具，把候选 URL 变成可阅读的正文：

```text
ctx.webFetch   → provider 注册、选择、fallback 和显式 provider
web_fetch      → 单页参数校验、调用 ctx.webFetch、裁剪和格式化
web_fetch_many → 批量抓取、逐 URL 错误隔离、按行过滤和匹配计数
```

当前标准 preset 使用 DeepSeek Fetch 作为主 provider，直接 HTTP 抓取作为可重试
错误的 fallback；Tavily Extract 和 Serper Scrape 作为可显式选择的 provider。

设计要求：

- 使用统一的 `FetchBackend` 接口；
- 工具名和参数不随后端变化；
- 主后端遇到可重试错误时，可自动切到备用后端；
- 模型可显式选择 provider，用 HTTP 后端保留 Markdown 可能丢掉的元数据和分页
  链接；
- 批量工具只做有限次顺序抓取，不做队列或调度；
- 不把厂商字段原样暴露给模型；
- Core 的 `ctx.tools` 注册表和 Agent Loop 不需要修改。

## 2. 为什么放在 plugins

`src/core/tools/registry.ts` 只负责工具注册、schema 投影和执行；抓取的请求、
鉴权、响应映射和 fallback 属于具体能力，不放进 Core。

Web Fetch 包含以下独立职责：

- DeepSeek Fetch、Tavily Extract、Serper Scrape 和直接 HTTP 的请求/响应；
- 直接 HTTP 下载、HTML 转文本、分页链接提取和错误诊断；
- 后端选择、显式 provider 和 fallback；
- 批量 URL 循环、逐 URL 错误隔离和按行过滤；
- 错误分类与 fallback；
- 单元测试和独立文档。

## 3. 目录

```text
src/plugins/web-fetch/
├── README.md              # 使用方式和配置
├── service.ts             # ctx.webFetch：provider 注册、选择、fallback 和显式 provider
├── tool.ts                # 注册 web_fetch / web_fetch_many
├── types.ts               # FetchBackend / FetchRequest / FetchResult / PaginationLinks / FetchError
├── fallback.ts            # 可重试错误时切换 provider
├── http.ts                # 通用直连 HTTP 抓取 + 分页链接提取 provider 插件
└── backends/
    ├── deepseek.ts        # DeepSeek Fetch provider 插件
    ├── tavily.ts          # Tavily Extract provider 插件
    └── serper.ts          # Serper Scrape provider 插件
```

测试放在 `test/web-fetch.test.ts`。

### 3.1 运行时架构

```mermaid
flowchart LR
    AL[AgentLoop] -->|schemas / execute| TR[ToolRegistry]
    TR -->|web_fetch / web_fetch_many| WT[web-fetch/tool.ts]
    WT -->|抓取请求| WF[ctx.webFetch]
    WF -->|显式 provider 或主 provider| P[DeepSeek / Tavily / Serper / HTTP]
    WF -->|可重试错误| H[配置的备用 provider]
    P -->|title / content / pagination| FR[FetchResult]
    H -->|title / content / pagination| FR
    FR --> WT
    WT -->|文本结果| TR
    TR -->|tool result| AL
```

阅读方式：

- `ToolRegistry` 只负责注册和转发，不认识具体抓取服务商；
- `web-fetch/tool.ts` 负责参数校验、批量循环、内容裁剪和结果格式化；
- `ctx.webFetch` 负责 provider 选择、显式 provider 和 fallback；
- 显式 `provider` 会直接使用该 provider，不再尝试 fallback；
- fallback 只在主 provider 失败且错误可重试时发生，不会同时请求两个 provider。

### 3.2 模块依赖

```text
web-fetch/tool.ts
└── ctx.webFetch（通过 Cordis 注入）

web-fetch/service.ts
├── ./fallback.ts
├── ./types.ts
└── 不 import 具体 provider

web-fetch/backends/deepseek.ts → ./types.ts, fetch(/v1/tools/fetch)
web-fetch/backends/tavily.ts   → ./types.ts, fetch(/extract)
web-fetch/backends/serper.ts   → ./types.ts, fetch(scrape endpoint)
web-fetch/http.ts              → ./types.ts, fetch(目标页面)
```

`web-fetch` 不 import `src/core` 的工具实现；`core/tools` 也不 import
`web-fetch`。模块映射由 `src/app/preset-resolver.ts` 提供。

## 4. 后端接口

```ts
export interface FetchRequest {
  url: string
  /** 显式 provider；指定后跳过主/备 fallback。 */
  provider?: string
  signal?: AbortSignal
}

export interface PaginationLinks {
  next?: string
  last?: string
}

export interface FetchResult {
  url: string
  title: string
  content: string
  pagination?: PaginationLinks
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

`url` 是后端能确认的最终 URL：HTTP 后端返回重定向后的地址，其余后端通常返回
请求 URL 或厂商响应中的 URL。`content` 是后端自己的正文格式：DeepSeek、
Tavily、Serper 返回 Markdown/纯文本，HTTP 后端返回去掉标签的纯文本。

`pagination` 是可选的下一页/末页提示。只有能读取原始 HTML 的 HTTP 后端会
填充；其余后端不解析分页。

`provider` 是请求级选择，不改变 preset 的默认主/备配置。

## 5. DeepSeek Fetch

### 5.1 请求

```json
{
  "url": "https://example.com/article"
}
```

请求 URL：

```text
{DEEPSEEK_BASE_URL}/v1/tools/fetch
```

默认 `https://api.deepseek.com/v1/tools/fetch`，鉴权使用
`Authorization: Bearer <DEEPSEEK_API_KEY>`。

URL 约束：

- 长度不超过 8192；
- 必须是带 host 的 HTTP/HTTPS URL；
- 不能携带用户名或密码。

后端和工具层都会检查这些约束。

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
- 响应不包含最终 URL，`url` 使用规范化后的请求 URL；
- 响应不提供分页链接；需要 `Next page` / `Last page` 时显式使用
  `provider: http`。

DeepSeek 文档说明抓取结果受目标站点可用性和访问策略影响。实际测试中，
DeepSeek Fetch 生成的 Markdown 可能省略上映年份、分页导航等非正文信息；
HTTP 后端会保留这些纯文本字段，因此批量列表抓取优先显式选择 `http`。

## 6. Tavily Extract

请求：

```json
{
  "urls": "https://example.com/article",
  "extract_depth": "basic",
  "include_images": false
}
```

Endpoint 为 `{TAVILY_BASE_URL}/extract`，鉴权使用
`Authorization: Bearer <TAVILY_API_KEY>`。

响应映射：

- `results[0].raw_content` → `content`；
- `results[0].url` → `url`，缺失时使用请求 URL；
- 第一个一级标题（`# `）→ `title`，忽略较低级标题；
- HTTP 200 但正文为空、或只返回 `failed_results` 时，抛可重试 `FetchError`，
  允许 fallback 到 HTTP；
- 不解析 HTML 分页。

详见 [tavily.md](tavily.md)。

## 7. Serper Scrape

请求：

```json
{
  "url": "https://example.com/article",
  "includeMarkdown": true
}
```

Endpoint 为 `{SERPER_SCRAPE_BASE_URL}`，默认
`https://scrape.serper.dev`，鉴权使用 `X-API-KEY`。请求固定带
`includeMarkdown: true`，否则响应通常只有 `text`，没有 Markdown。

响应映射：

- `markdown` 优先，其次 `text` → `content`；
- `metadata.title` / 顶层 `title` / 第一个一级标题（`# `）→ `title`；
- `metadata.url` → `url`，缺失时使用请求 URL；
- 正文为空时抛可重试 `FetchError`；
- 不解析 HTML 分页。

Serper 是可选 provider：缺少 `SERPER_API_KEY` 时插件打印警告并跳过注册。
详见 [serper.md](serper.md)。

## 8. HTTP 后端

`http.ts` 不依赖第三方 API：

- 只接受 http(s) URL，拒绝凭据；
- 下载上限固定 2 MiB；
- 超时 20 秒；
- HTML 去掉 `script/style` 等噪声后转成纯文本，并提取 `<title>`；
- 从 HTML 提取 `next` / `last` 分页链接：优先看 `rel`、`class`，其次匹配
  `下一页`、`末页`、`next`、`last` 等常见文本；
- 非 HTML 的文本/JSON/XML 原样返回；
- 非 2xx 响应会识别反爬/JavaScript 挑战页并写进错误信息；
- 网络错误、超时、`408`、`429`、`5xx` 标记为可重试。

分页提取是有意保守的启发式规则，只覆盖常见 WordPress/博客主题。站点使用
自定义 CSS 类或纯 JavaScript 分页时，`pagination` 可能为空。

它作为标准 preset 的 fallback：当 DeepSeek Fetch 返回可重试错误时，再尝试
直接抓取同一 URL。所有后端都只发送只读请求。

## 9. 工具定义与返回格式

### 9.1 `web_fetch`

```ts
{
  name: 'web_fetch',
  description: 'Fetch one web page and return its readable text, with the final URL, title, and any next/last pagination links. Use on pages found by web_search.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      max_chars: { type: 'integer', minimum: 500, maximum: 20000 },
      provider: { type: 'string', enum: ['auto', 'deepseek', 'tavily', 'serper', 'http'] },
    },
    required: ['url'],
    additionalProperties: false,
  },
}
```

- `url`：必填，绝对 http(s) URL，不能带用户名/密码；
- `max_chars`：输出正文上限，默认 6000，最小 500，最大 20000；
- `provider`：`auto` 使用 preset 的主/备 provider；指定具体值时只使用该
  provider，不触发 fallback。枚举值由 `ctx.webFetch.list()` 在工具注册时生成。

返回格式：

```text
URL: https://example.com/article
Title: Example article
Next page: https://example.com/list/page/2
Last page: https://example.com/list/page/23

正文……
```

`Next page` / `Last page` 只在后端提供分页信息时出现。正文超过 `max_chars`
时截断并追加：

```text
[text truncated at 6000 chars]
```

### 9.2 `web_fetch_many`

```ts
{
  name: 'web_fetch_many',
  description: 'Fetch up to 10 web pages in one call, sequentially. Use for paginated lists or several candidate pages. Optional filter returns only lines containing a phrase plus the preceding line, and reports match counts.',
  parameters: {
    type: 'object',
    properties: {
      urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
      max_chars: { type: 'integer', minimum: 500, maximum: 20000 },
      filter: { type: 'string' },
      provider: { type: 'string', enum: ['auto', 'deepseek', 'tavily', 'serper', 'http'] },
    },
    required: ['urls'],
    additionalProperties: false,
  },
}
```

- `urls`：1–10 个绝对 http(s) URL，按数组顺序串行抓取；
- `max_chars`：每一页的输出上限，默认 4000；
- `filter`：可选纯文本过滤（大小写不敏感）。只保留包含该文本的行及紧邻的
  上一行，用于在分页列表中保留“标题 + 目标字段”这类成对信息；
- `provider`：与 `web_fetch` 相同。

批量返回格式：

```text
URL: https://example.com/list
Title: Paged list
Matches: 4

四渡-HD1080P/2160P-MKV-中文字幕
上映年份：2026
孤军突围-HD1080P/2160P-MKV-中文字幕
上映年份：2026
...

---

URL: https://example.com/missing
ERROR: HTTP 404 Not Found for ...

---

Total matches: 8
```

行为约定：

- 单个 URL 校验或抓取失败时写入 `ERROR:` 段落，继续处理后续 URL；
- `filter` 为空或省略时返回每页正文，不做行过滤；
- `Matches` 是该页匹配行数，`Total matches` 是整批匹配行数；
- 每页正文仍受 `max_chars` 截断；
- 工具不自动跟随 `Next page`；模型读取分页提示后自行组织下一批 URL；
- 当前最多 10 个 URL，23 页列表需要 3 次批量调用。

## 10. 配置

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

- id: web-fetch-tavily
  name: web-fetch-tavily
  config:
    apiKeyEnv: TAVILY_API_KEY
    baseURLEnv: TAVILY_BASE_URL

- id: web-fetch-serper
  name: web-fetch-serper
  config:
    apiKeyEnv: SERPER_API_KEY
    baseURLEnv: SERPER_SCRAPE_BASE_URL

- id: web-fetch-http
  name: web-fetch-http

- id: tool-web-fetch
  name: tool-web-fetch
```

规则：

- `provider` 是主抓取 provider，`fallback` 是备用 provider；
- `fallback: none` 时不创建备用 provider；
- provider 插件从 `apiKeyEnv` / `baseURLEnv` 指定的环境变量读取配置；
- `web-fetch-http` 不需要密钥；
- `web-fetch-serper` 缺少 `SERPER_API_KEY` 时警告并跳过；
- `web_fetch` / `web_fetch_many` 的 `provider` 参数可以覆盖单次调用的默认
  选择；显式选择不触发 fallback；
- 修改 preset 后需要重启 TUI，运行中的会话不会重新读取工具列表。

## 11. 错误与 fallback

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

Tavily 使用 `detail.error`，Serper 使用 `message` / `error`。后端统一转换成
`FetchError`，并标记是否可重试：

- `400`：请求参数错误，不可重试；
- `401`：API Key 缺失或无效，不可重试；
- `402`：余额不足，不可重试；
- `403`：安全策略拒绝，不可重试；
- `404`：目标页面没有可提取正文，不可重试；
- `408`、`429`、`5xx`：下游超时、限流或服务端错误，可重试；
- 网络错误、超时：可重试；
- Tavily `failed_results`、Serper/Tavily 空正文：可重试；
- 其他 `4xx`：默认不可重试。

启用 fallback 时：

```text
主后端成功 → 返回主后端结果
主后端可重试失败 → 调用备用后端一次
主后端不可重试失败 → 直接返回错误
备用后端失败 → 返回备用后端错误
```

显式 `provider` 时：

```text
provider 已注册 → 只调用该 provider，不触发 fallback
provider 未注册 → 返回不可重试的 FetchError
```

`web_fetch_many` 在工具层隔离错误：单个 URL 的 4xx、网络错误或 URL 校验失败
只写入该 URL 的 `ERROR:` 段落，其余 URL 继续抓取。批量工具不会因为一个失败
而整体抛错，也不会自动重试。

当前不实现自动重试、退避、熔断、多级 fallback 链或按内容质量自动换后端。

## 12. 测试

`test/web-fetch.test.ts` 使用本地 HTTP 服务，不访问真实 API：

- DeepSeek Fetch 的 Authorization、路径和 body；
- DeepSeek `title` / `content` 映射和 `max_chars` 截断；
- Tavily Extract 的 Bearer header、`/extract` 路径、body 和正文映射；
- Tavily `failed_results` 时切到 HTTP fallback；
- Serper Scrape 的 `X-API-KEY` header、`{ url, includeMarkdown: true }` body
  和 Markdown/元数据映射；
- DeepSeek 可重试失败后切到 HTTP 后端；
- DeepSeek 不可重试失败（如 404）不触发 fallback；
- `FallbackFetchBackend` 不处理不可重试错误；
- 显式 `provider: http` 跳过 DeepSeek 和 fallback；
- HTTP 后端提取 HTML 标题、正文和 next/last 分页链接；
- HTTP 后端识别本地 `850` 反爬挑战页；
- `web_fetch_many` 按行过滤、输出逐页匹配数、总计匹配数和逐 URL 错误；
- `web_fetch_many` 拒绝空 URL 列表、超过 10 个 URL 和非字符串 filter；
- 非 http(s)、非法 URL、带凭据 URL 和未知 provider 会被工具层拒绝。

真实站点和真实服务商调用只做手动 smoke test，避免网络和计费影响默认测试。

## 13. 暂不做

- 多后端结果聚合；
- 多级 fallback 链、重试次数、退避和熔断；
- 自动跟随 `Next page` 的爬取队列、并发调度和去重；
- 基于 CSS 选择器或结构化 schema 的字段抽取；
- 内容质量检测和“成功但丢字段”时的自动换后端；
- 缓存、条件请求（`ETag` / `Last-Modified`）；
- PDF、图片、音视频解析；
- JavaScript 渲染；
- 来源白名单执行；
- 真实 API 的 CI 测试。

`web_fetch_many` 是有限批量的顺序抓取，不是 crawler。需要持续抓取、并发上限、
跨页去重或定时调度时，应新增独立的 crawler/scheduler 插件，而不是继续扩展
这个工具。

## 14. 当前约定

- 标准 preset 使用 DeepSeek Fetch 主抓取、直接 HTTP fallback；
- Tavily Extract 和 Serper Scrape 可按需显式选择；Serper 缺 key 时跳过；
- DeepSeek Fetch 与 Search 共用 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`；
  Tavily Extract 与 Search 共用 `TAVILY_API_KEY` / `TAVILY_BASE_URL`；
- `web_fetch` 接收单个 URL；`web_fetch_many` 接收 1–10 个 URL，按顺序抓取；
- `web_fetch_many` 的 `filter` 是纯文本行过滤，匹配行加前一行，并输出逐页和
  总计匹配数；
- 显式 `provider` 跳过 fallback；不指定时使用 preset 的主/备 provider；
- HTTP 后端返回纯文本和 next/last 分页提示；其余后端返回 Markdown/纯文本，
  通常没有分页提示且可能丢字段；
- 批量工具不自动跟随分页，分页 URL 由模型根据 `Last page` 或页面规则组织；
- 单次提问受 AgentLoop 的 24 轮上限；23 页列表用 `web_fetch_many` 约 3 次
  批量调用，其余轮次留给站点定位和最终回答；
- 搜索结果仍只作为候选来源；需要正文时由模型调用抓取工具。
