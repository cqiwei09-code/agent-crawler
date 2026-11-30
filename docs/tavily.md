# Tavily 后端（Search 与 Extract）

> 当前状态：已实现。Tavily 同时接入 `ctx.webSearch` 和 `ctx.webFetch`：
> `web-search-tavily` 提供搜索，`web-fetch-tavily` 提供正文提取。
> 搜索的 provider 排序见 [websearch.md](websearch.md)。

## 1. 目标

在统一接口后面接入两个 Tavily 能力：

```text
POST https://api.tavily.com/search    → SearchBackend
POST https://api.tavily.com/extract   → FetchBackend
```

约束：

- 使用现有 `SearchBackend` / `FetchBackend` 接口；
- 工具名和参数不变；
- 搜索一次只使用一个 provider；
- 正文提取结果映射成 `FetchResult`，不把厂商字段直接暴露给模型；
- Core、AgentLoop、TUI 不感知 Tavily；
- 鉴权、请求和响应映射留在 provider 插件内。

## 2. 文件与依赖

```text
src/plugins/websearch/backends/tavily.ts   # TavilySearchBackend
src/plugins/web-fetch/backends/tavily.ts   # TavilyFetchBackend
test/websearch.test.ts
test/web-fetch.test.ts
```

两个插件都注册到各自的能力 seam：

```text
web-search-tavily → ctx.webSearch.register({ name: 'tavily', ... })
web-fetch-tavily  → ctx.webFetch.register({ name: 'tavily', ... })
```

两者复用同一组环境变量：

```env
TAVILY_API_KEY=
TAVILY_BASE_URL=https://api.tavily.com
```

缺少 `TAVILY_API_KEY` 时两个插件都会在启动时报错。

## 3. Tavily Search

### 3.1 请求

```json
{
  "query": "2025 AI Agent 产品发布",
  "max_results": 10,
  "search_depth": "basic",
  "include_raw_content": false,
  "include_published_date": true,
  "topic": "general"
}
```

鉴权：

```text
Authorization: Bearer <TAVILY_API_KEY>
```

映射：

| 我们的字段 | Tavily 字段 | 说明 |
| --- | --- | --- |
| `query` | `query` | 原样传递 |
| `count` | `max_results` | 统一上限 50，Tavily 单次最多 20，后端取 `min(20, count)` |
| 固定值 | `search_depth` | `basic`，1 credit |
| 固定值 | `include_raw_content` | `false`，正文交给 `web_fetch` |
| 固定值 | `include_published_date` | 为 `date` 映射提供发布时间 |
| 固定值 | `topic` | `general` |
| 暂不传 | `include_answer` | 不让 Tavily 生成答案 |
| 暂不传 | `include_images` | 不处理图片 |
| 暂不传 | `include_domains` / `exclude_domains` | 后续来源白名单再接入 |
| 暂不传 | `start_date` / `end_date` / `time_range` | 后续时间范围再接入 |

### 3.2 响应

```json
{
  "query": "...",
  "results": [
    {
      "title": "...",
      "url": "https://...",
      "content": "短描述",
      "published_date": "Tue, 11 Mar 2025 17:00:00 GMT"
    }
  ],
  "response_time": 1.67,
  "request_id": "..."
}
```

映射到统一 `SearchResult`：

| Tavily | SearchResult | 说明 |
| --- | --- | --- |
| `title` | `title` | 缺失时为空字符串 |
| `url` | `url` | 缺失时为空字符串 |
| `content` | `snippet` / `summary` | Tavily 的短描述 |
| `published_date` | `date` | 保留原始日期字符串 |
| 无 | `siteName` | 不伪造 |
| 无 | `authority` | 不伪造 |

空 `results` 是正常结果，质量分为 0，`auto` 模式会继续尝试其他 provider。

## 4. Tavily Extract

### 4.1 请求

```json
{
  "urls": "https://example.com/article",
  "extract_depth": "basic",
  "include_images": false
}
```

- `urls` 可以传单个 URL 或 1–20 个 URL；抓取工具一次只传一个；
- `extract_depth: basic` 使用基础提取；
- 不请求图片；
- 默认返回 Markdown；
- 请求超时 30 秒。

### 4.2 响应

```json
{
  "results": [
    {
      "url": "https://example.com/article",
      "raw_content": "# Example article\n\n正文……"
    }
  ],
  "failed_results": [
    {
      "url": "https://example.com/unavailable",
      "error": "Failed to retrieve content"
    }
  ]
}
```

映射规则：

- `results[0].raw_content` → `FetchResult.content`；
- `results[0].url` → `FetchResult.url`，缺失时使用请求 URL；
- 取正文第一个一级标题（`# `）作为 `title`，没有则为空；忽略 `##` 等较低级
  标题，避免把 `## Contents` 之类的导航标题当成页面标题；
- HTTP 200 也可能只返回 `failed_results`，此时转换成可重试的 `FetchError`；
- `failed_results[].error` 写入错误信息，便于诊断。

Tavily Extract 返回 Markdown，不解析 HTML，因此通常没有 `pagination`。
需要 `Next page` / `Last page` 时显式使用 `provider: http`。

## 5. 配置

```yaml
- id: web-search-tavily
  name: web-search-tavily
  config:
    apiKeyEnv: TAVILY_API_KEY
    baseURLEnv: TAVILY_BASE_URL

- id: web-fetch-tavily
  name: web-fetch-tavily
  config:
    apiKeyEnv: TAVILY_API_KEY
    baseURLEnv: TAVILY_BASE_URL
```

`apiKey` / `baseURL` 可以直接写在插件配置里，优先级高于环境变量。

## 6. 错误与 fallback

`SearchError` / `FetchError` 都携带 `status` 和 `retryable`：

- 网络错误、超时：可重试；
- `408`、`429`、`434`：可重试；
- `5xx`：可重试；
- `400`、`401`、`402`、`403`、`432`、`433`：不可重试；
- 响应不是合法 JSON：可重试；
- Tavily Extract 的 `failed_results`：可重试，允许 fallback 到 HTTP。

搜索的 `auto` 模式不按 `retryable` 决定是否换 provider；任何失败都会降低评分
并继续尝试。抓取的 fallback 只在 `FetchError.retryable === true` 时切换，规则
见 [web-fetch.md](web-fetch.md)。

## 7. 测试

`test/websearch.test.ts` 覆盖：

- Bearer header、请求字段和 `max_results` 截断；
- `title` / `url` / `content` / `published_date` 映射。

`test/web-fetch.test.ts` 覆盖：

- Bearer header、`/extract` 路径和请求 body；
- `raw_content`、标题提取和正文输出；
- HTTP 200 + `failed_results` 时切换到 HTTP fallback。

真实 Tavily 调用只做手动 smoke test，不放进默认测试，避免网络和计费。

## 8. 暂不做

- `include_answer`、图片搜索；
- 域名白名单、时间范围、来源过滤；
- Tavily Crawl / Map；
- 批量提取（工具层一次只传一个 URL）；
- 提取结果的语义重排；
- 搜索缓存。
