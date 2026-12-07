# web-fetch

## 职责

提供抓取能力 seam 和面向模型的抓取工具：

```text
ctx.webFetch       抓取 provider 注册、选择、fallback 链、经验排序和显式 provider
web_fetch          单页参数校验、抓取、正文裁剪和格式化
web_fetch_many     批量抓取、逐 URL 错误隔离、按行过滤和匹配计数
```

具体 provider：

```text
POST {DEEPSEEK_BASE_URL}/v1/tools/fetch
POST {TAVILY_BASE_URL}/extract
POST {SERPER_SCRAPE_BASE_URL}
GET  {目标 URL}（直接 HTTP）
```

## 文件

- `service.ts`：`WebFetchService` / `ctx.webFetch`，provider 注册和 fallback。
- `tool.ts`：注册 `web_fetch` / `web_fetch_many`，不 import 具体 provider。
- `types.ts`：`FetchBackend`、`FetchRequest`、`FetchResult`、`PaginationLinks`、
  `FetchError`。
- `fallback.ts`：按可重试错误切换 provider。
- `backends/deepseek.ts`：DeepSeek Fetch provider 插件。
- `backends/tavily.ts`：Tavily Extract provider 插件。
- `backends/serper.ts`：Serper Scrape provider 插件。
- `http.ts`：通用直连 HTTP 抓取 provider 插件，并提取 next/last 分页链接。

## 组合方式

插件由 [src/core/preset/standard.yml](../../../src/core/preset/standard.yml) 声明：

```yaml
- id: web-fetch-service
  name: web-fetch-service
  config:
    provider: tavily
    fallbacks:
      - firecrawl
      - deepseek
      - http
      - serper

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

provider 配置优先读取 `apiKey` / `baseURL`；未提供时读取对应的环境变量。
`web-fetch-http` 不需要密钥；`web-fetch-serper` 缺少 `SERPER_API_KEY` 时警告并
跳过。`fallbacks` 按顺序尝试，只有可重试错误才前进到下一个后端；挂载
[tool-memory](../../../docs/tool-memory.md) 时按站点类别重排。设计说明见 [docs/web-fetch.md](../../../docs/web-fetch.md)。

## 工具参数

`web_fetch`：

- `url`：绝对 http(s) URL，不能带用户名或密码；
- `max_chars`：正文上限，500–20000，默认 6000；
- `provider`：`auto`（默认，走主/备 provider）或已注册的 provider，如 `http`、
  `deepseek`、`tavily`、`serper`。显式 provider 不触发 fallback。

`web_fetch_many`：

- `urls`：1–10 个绝对 http(s) URL，按顺序抓取；
- `max_chars`：每页正文上限，500–20000，默认 4000；
- `filter`：可选纯文本过滤，只返回包含该文本的行及其上一行，并统计匹配数；
- `provider`：同 `web_fetch`。

批量结果中的单个 URL 失败会写成 `ERROR:` 段落，不影响其余 URL。HTTP provider
会返回 `Next page` / `Last page` 提示；DeepSeek、Tavily 和 Serper 返回已转换的
Markdown，不解析 HTML 分页。
