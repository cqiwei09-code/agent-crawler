# Tavily 后端与搜索 fallback

> 当前状态：已实现。Tavily 是 `ctx.webSearch` 的一个 provider；
> provider 选择和 fallback 由 [src/core/preset/standard.yml](../src/core/preset/standard.yml)
> 声明，仅在可重试错误时切换。

## 1. 目标

在现有 `src/plugins/websearch` 上增加 Tavily 搜索后端：

```text
POST https://api.tavily.com/search
Authorization: Bearer <TAVILY_API_KEY>
Content-Type: application/json
```

同时满足以下约束：

- 使用现有 `SearchBackend` 接口，便于继续增加后端；
- `web_search` 工具名和参数不变；
- 一次搜索只使用一个后端，不做多引擎结果聚合；
- fallback 只处理临时故障，不掩盖鉴权、参数或配置错误；
- Core、AgentLoop、TUI 不感知具体搜索服务商。

## 2. 架构

```mermaid
flowchart LR
    AL[AgentLoop] -->|ctx.tools.execute| TR[ToolRegistry]
    TR -->|web_search| WP[websearch/tool.ts]
    WP -->|search| WS[ctx.webSearch]
    WS -->|provider 配置| P[主 provider：Tavily 或 DeepSeek]
    WS -.->|可重试错误<br/>且启用 fallback| S[备用 provider]
    WS -.->|不可重试错误| E[直接抛错]
    P -->|POST| API1[DeepSeek Search / Tavily API]
    S -->|POST| API2[另一个搜索 API]
    API1 -->|SearchResult[]| WP
    API2 -->|SearchResult[]| WP
    WP -->|格式化文本| TR
    TR -->|tool result| AL
```

Tavily 和 DeepSeek Search 使用同一个工具入口：

```text
web_search(query, count, need_content)
```

只是后端配置不同。fallback 是调用策略，不改变工具协议。

## 3. 文件结构

```text
src/plugins/websearch/
├── index.ts                  # 选择/组合后端，注册 web_search
├── types.ts                  # SearchBackend / SearchRequest / SearchResult / SearchError
├── fallback.ts               # 按可重试错误切换后端
└── backends/
    ├── deepseek.ts           # DeepSeek Search
    └── tavily.ts             # Tavily Search
```

测试：

```text
test/websearch.test.ts
```

Tavily provider 本身不新增 Core 文件；通用的 preset 管理位于
`src/core/preset`，不认识任何搜索厂商。

## 4. 依赖关系

```mermaid
flowchart TD
    M[src/core/preset/standard.yml] --> PR[preset-resolver.ts]
    PR --> W[websearch/tool.ts]
    PR --> S[websearch/service.ts]
    PR --> D[backends/deepseek.ts]
    PR --> V[backends/tavily.ts]
    W --> S
    S --> T[websearch/types.ts]
    S --> F[fallback.ts]
    F --> T
    V --> API[Tavily API]
    D --> DS[DeepSeek Search API]

    TR[core/tools/registry.ts] -.->|ctx.tools| W
```

依赖约束：

- `tavily.ts` 和 `deepseek.ts` 只实现 `SearchBackend`，并作为 provider 插件注册；
- `fallback.ts` 只依赖 `SearchBackend`、`SearchRequest` 和可重试错误判定；
- `service.ts` 负责 provider 注册、选择和 fallback；
- `tool.ts` 负责 `web_search` schema、参数校验和结果格式化；
- Core 不认识 Tavily 或 DeepSeek Search。

## 5. Tavily 请求

### 5.1 基本信息

| 项 | 值 |
| --- | --- |
| Endpoint | `POST https://api.tavily.com/search` |
| 鉴权 | `Authorization: Bearer <TAVILY_API_KEY>` |
| Content-Type | `application/json` |
| 默认搜索深度 | `basic` |
| `max_results` | 0–20，默认 10 |

### 5.2 请求字段

第一版使用：

```json
{
  "query": "2025 AI Agent 产品发布",
  "max_results": 10,
  "search_depth": "basic",
  "include_raw_content": false,
  "include_published_date": true,
  "include_favicon": true,
  "topic": "general"
}
```

映射：

| 我们的字段 | Tavily 字段 | 说明 |
| --- | --- | --- |
| `query` | `query` | 原样传递 |
| `count` | `max_results` | 统一上限 50，Tavily 单次最多 20，后端按 `min(20, count)` 截断 |
| `needContent` | `include_raw_content` | true 时传 `"markdown"` |
| 固定值 | `search_depth` | 第一版 `basic` |
| 固定值 | `include_published_date` | 为 `date` 映射提供发布时间 |
| 固定值 | `include_favicon` | 为 `siteIcon` 映射提供图标 |
| 固定值 | `topic` | `general` |
| 暂不传 | `include_answer` | 不让 Tavily 生成答案 |
| 暂不传 | `include_images` | 不处理图片 |
| 暂不传 | `include_domains` / `exclude_domains` | 后续来源白名单再接入 |
| 暂不传 | `start_date` / `end_date` / `time_range` | 产品时间范围后续接入 |

`search_depth` 的成本：

- `basic`、`fast`、`ultra-fast`：1 credit；
- `advanced`：2 credits。

第一版固定 `basic`，不让模型切换。

## 6. Tavily 响应映射

Tavily 成功响应主要字段：

```json
{
  "query": "...",
  "results": [
    {
      "title": "...",
      "url": "https://...",
      "content": "短描述",
      "score": 0.81,
      "raw_content": "完整正文",
      "published_date": "Tue, 11 Mar 2025 17:00:00 GMT",
      "favicon": "https://.../favicon.png"
    }
  ],
  "response_time": 1.67,
  "request_id": "..."
}
```

映射到统一 `SearchResult`：

| Tavily | SearchResult | 说明 |
| --- | --- | --- |
| `title` | `title` | 缺失时给空字符串 |
| `url` | `url` | 缺失时给空字符串 |
| `content` | `snippet` / `summary` | Tavily 的短描述 |
| `score` | `score` | 0–1 相关性分数，通用字段 |
| `raw_content` | `content` | 仅 `needContent=true` 时使用 |
| `published_date` | `date` | Tavily 原始日期字符串 |
| `favicon` | `siteIcon` | 站点图标 |
| 无 | `siteName` | 不伪造 |
| 无 | `authority` | 不伪造 |

Tavily 的 `score` 不写入 DeepSeek 的 `rerankScore`（0–3），避免不同后端的
分数字义混淆。

## 7. Provider 选择与 fallback

Provider 选择和 fallback 由 [src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明：

```yaml
- id: web-search-service
  name: web-search-service
  config:
    provider: deepseek
    fallback: tavily

- id: web-search-tavily
  name: web-search-tavily
  config:
    apiKeyEnv: TAVILY_API_KEY
    baseURLEnv: TAVILY_BASE_URL

- id: web-search-deepseek
  name: web-search-deepseek
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    baseURLEnv: DEEPSEEK_BASE_URL
```

规则：

- `provider` 是主 provider；
- `fallback` 为空或 `none` 时不启用 fallback；
- fallback 与主 provider 相同时不重复包装；
- provider 插件从 `apiKeyEnv` / `baseURLEnv` 读取凭据和端点；
- 主 provider 成功时不会调用 fallback；
- 不做并发请求、结果合并或多次重试。

`ctx.webSearch` 在每次搜索时解析主 provider 和 fallback：

```ts
const primary = this.providers.get(this.provider)
const secondary = this.providers.get(this.fallback)
const backend = secondary
  ? new FallbackSearchBackend(primary, secondary)
  : primary
```

## 8. 错误与 fallback 策略

`SearchError` 携带 `status` 与 `retryable`：

```ts
new SearchError(message, status, retryable)
```

触发 fallback 的情况：

- 网络错误或超时；
- `408 Request Timeout`；
- `429 Too Many Requests`；
- `5xx` 服务端错误；
- Tavily `434`（Flex tier 容量不足）。

不触发 fallback 的情况：

- 缺少 API Key；
- `400` / `401` / `402` / `403` / `404` / `422` 等请求或鉴权错误；
- 查询为空、参数越界等本地校验错误；
- 主后端返回空结果（这是成功结果，不是错误）。

`FallbackSearchBackend` 只做一次切换：

```ts
try {
  return await this.primary.search(request)
} catch (error) {
  if (!isRetryableSearchError(error)) throw error
  return this.secondary.search(request)
}
```

第一版不实现指数退避，也不在主后端成功但结果为空时切换。

## 9. 测试

`test/websearch.test.ts` 使用本地 HTTP 服务，不访问真实 API：

- DeepSeek 请求 Authorization 和 body 字段正确；
- DeepSeek `results` 映射为 `SearchResult`；
- Tavily Bearer header、请求字段和 `max_results` 截断正确；
- Tavily `title`、`url`、`content`、`raw_content`、`published_date`
  映射正确；
- 主后端返回可重试 `503` 时调用 fallback，并使用 fallback 结果；
- 主后端返回不可重试 `401` 时不调用 fallback。

真实 Tavily/DeepSeek 搜索只做手动 smoke test，不放进默认测试，避免网络和
计费。

## 10. 实现状态

已完成：

1. `SearchResult` 增加通用 `score`。
2. 新增 `SearchError`、`isRetryableSearchError`。
3. `backends/tavily.ts` 作为 provider 插件注册到 `ctx.webSearch`。
4. `fallback.ts` 由 `ctx.webSearch` 使用。
5. `src/core/preset/standard.yml` 声明 Tavily/DeepSeek provider 和 fallback 顺序。
6. `main.ts` 通过 preset loader 挂载插件，不再直接配置搜索后端。
7. 更新 `.env.example`、README、module-dependencies 和本目录 README。
8. 增加本地 Tavily、preset 与 fallback 测试。

## 11. 暂不做

- 多后端结果聚合；
- 多级 fallback 链；
- 重试次数、退避和熔断；
- `include_answer`；
- 图片搜索；
- `include_domains` / `exclude_domains` 白名单；
- `time_range` / `start_date` / `end_date`；
- Tavily Extract / Crawl；
- 搜索缓存。

这些能力后续按产品需求单独接入。
