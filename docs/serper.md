# Serper 后端（Search 与 Scrape）

> 当前状态：代码、本地测试和真实 Search / Scrape 冒烟均已完成。Serper 仍是
> 可选 provider，缺少密钥时会警告并跳过，不影响标准 preset 启动。

## 1. 目标

在统一接口后面接入 Serper 的两个能力：

```text
POST https://google.serper.dev/search   → SearchBackend
POST https://scrape.serper.dev          → FetchBackend
```

约束：

- 使用现有 `SearchBackend` / `FetchBackend` 接口；
- 搜索结果只作为候选来源，正文由 `web_fetch` 获取；
- 抓取结果统一映射为 `FetchResult`；
- 密钥、请求和响应映射留在 provider 插件内；
- 不因为新增 Serper 而强制所有用户配置第三份密钥。

## 2. 文件与配置

```text
src/plugins/websearch/backends/serper.ts   # SerperSearchBackend
src/plugins/web-fetch/backends/serper.ts   # SerperFetchBackend
test/websearch.test.ts
test/web-fetch.test.ts
```

环境变量：

```env
SERPER_API_KEY=
SERPER_BASE_URL=https://google.serper.dev
SERPER_SCRAPE_BASE_URL=https://scrape.serper.dev
```

preset：

```yaml
- id: web-search-serper
  name: web-search-serper
  config:
    apiKeyEnv: SERPER_API_KEY
    baseURLEnv: SERPER_BASE_URL

- id: web-fetch-serper
  name: web-fetch-serper
  config:
    apiKeyEnv: SERPER_API_KEY
    baseURLEnv: SERPER_SCRAPE_BASE_URL
```

缺少 `SERPER_API_KEY` 时：

- `web-search-serper` 打印警告，不注册 `serper` 搜索 provider；
- `web-fetch-serper` 打印警告，不注册 `serper` 抓取 provider；
- DeepSeek 和 Tavily 仍可正常使用。

## 3. Serper Search

### 3.1 请求

```json
{
  "q": "2026 战争片",
  "num": 10
}
```

| 项 | 值 |
| --- | --- |
| Endpoint | `POST {SERPER_BASE_URL}/search` |
| 鉴权 | `X-API-KEY: <SERPER_API_KEY>` |
| Content-Type | `application/json` |
| 单次上限 | 统一按 1–50 校验，默认 10 |

### 3.2 响应

```json
{
  "organic": [
    {
      "title": "2026 战争片列表",
      "link": "https://example.com/war-2026",
      "snippet": "页面摘要",
      "date": "2026-06-03"
    }
  ]
}
```

映射到统一 `SearchResult`：

| Serper | SearchResult | 说明 |
| --- | --- | --- |
| `title` | `title` | 缺失时为空字符串 |
| `link` | `url` | 缺失时为空字符串 |
| `snippet` | `snippet` / `summary` | 同一段文本同时填入两个字段 |
| `date` | `date` | 保留原始字符串 |
| 无 | `siteName` | 不伪造 |
| 无 | `authority` | 不伪造 |

只读取 `organic`。`knowledgeGraph`、`peopleAlsoAsk`、`relatedSearches` 等字段
暂不映射。

## 4. Serper Scrape

### 4.1 请求

```json
{
  "url": "https://example.com/article",
  "includeMarkdown": true
}
```

| 项 | 值 |
| --- | --- |
| Endpoint | `POST {SERPER_SCRAPE_BASE_URL}` |
| 鉴权 | `X-API-KEY: <SERPER_API_KEY>` |
| Content-Type | `application/json` |
| 超时 | 30 秒 |

`markdown` 是需要显式请求的可选字段，因此这里固定传 `includeMarkdown: true`；
否则响应通常只包含 `text`。

### 4.2 响应映射

```json
{
  "markdown": "# Example article\n\n正文……",
  "text": "纯文本正文",
  "metadata": {
    "title": "Example article",
    "url": "https://example.com/article"
  }
}
```

映射规则：

- `markdown` 优先，缺失时使用 `text`；
- `metadata.title` 优先，其次响应顶层 `title`，最后取正文第一个一级标题
  （`# `），忽略 `##` 等较低级标题；
- `metadata.url` 优先，缺失时使用请求 URL；
- `markdown` 和 `text` 都为空时转换成可重试的 `FetchError`，允许 fallback 到
  HTTP；
- Scrape 返回 Markdown/纯文本，不解析 HTML，因此没有 `pagination`。

> 说明：真实 Scrape 已确认 `markdown` 正文和页面标题可以正常取得；不同站点的
> `metadata` 字段可能不同，遇到异常响应时以实际字段为准。

## 5. 错误处理

`SearchError` / `FetchError` 携带 `status` 和 `retryable`：

- 网络错误、超时：可重试；
- `408`、`429`、`5xx`：可重试；
- 其他 `4xx`（如 `400`、`401`、`403`）：不可重试；
- 响应不是合法 JSON：可重试；
- Scrape 返回空正文：可重试。

错误消息优先读取响应中的 `message`、`error` 字符串或 `error.message`。

搜索 `auto` 模式下，Serper 调用失败会降低评分并继续尝试其他 provider；抓取
fallback 只在 `FetchError.retryable === true` 时切换。

## 6. 测试

`test/websearch.test.ts` 覆盖：

- `X-API-KEY` header；
- `/search` 路径和 `{ q, num }` body；
- `organic[].title/link/snippet/date` 映射。

`test/web-fetch.test.ts` 覆盖：

- `X-API-KEY` header；
- Scrape endpoint 和 `{ url, includeMarkdown: true }` body；
- `markdown`、`metadata.title`、`metadata.url` 映射。

真实 Serper 调用只做手动 smoke test，不放进默认测试，避免网络和计费影响。
本次冒烟确认了 Search 返回 `organic[]`，以及 Scrape 能返回 Markdown 正文和
`Example Domain` 页面标题。

## 7. 暂不做

- `knowledgeGraph`、`peopleAlsoAsk`、`relatedSearches`；
- 图片、新闻、地点等 Serper 专用搜索类型；
- 批量 scrape；
- 真实 Serper 调用的 CI 测试；
- 搜索缓存和跨进程质量分。
