# Web Search 工具设计

> 当前实现：搜索能力拆成 `ctx.webSearch`、DeepSeek/Tavily/Serper provider 和
> `web_search` 工具；provider 组合由
> [src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明，
> `auto` 模式按历史检索质量动态排序。

## 1. 目标

提供一个面向模型的 `web_search` 工具，并把厂商协议隔离在 provider 插件内：

```text
ctx.webSearch  → provider 注册、质量评分、自动排序和显式选择
web_search     → 参数校验、调用 ctx.webSearch、格式化结果
```

设计要求：

- 使用统一的 `SearchBackend` 接口；
- 工具名和参数不随后端变化；
- 新 provider 只新增 `backends/*.ts` 和 preset 条目；
- 一次搜索只返回一个 provider 的结果，不做多引擎结果合并；
- 不指定 provider 时，优先使用历史质量更高的后端；
- 单次调用可显式指定 provider，用于人工换引擎重试；
- 搜索结果只作为候选来源，正文证据继续由 `web_fetch` 获取；
- Core、AgentLoop 和 TUI 不感知具体搜索服务商。

`web_fetch` 使用同一套 provider 组合方式，设计见
[web-fetch.md](web-fetch.md)。

## 2. 目录

```text
src/plugins/websearch/
├── README.md              # 使用方式和配置
├── service.ts             # ctx.webSearch：provider 注册、质量评分和排序
├── tool.ts                # 注册 web_search
├── types.ts               # SearchBackend / SearchRequest / SearchResult / SearchError
└── backends/
    ├── deepseek.ts        # DeepSeek Search provider 插件
    ├── tavily.ts          # Tavily Search provider 插件
    └── serper.ts          # Serper Search provider 插件
```

测试放在 `test/websearch.test.ts`。

### 2.1 运行时架构

```mermaid
flowchart LR
    AL[AgentLoop] -->|schemas / execute| TR[ToolRegistry]
    TR -->|web_search| WT[websearch/tool.ts]
    WT -->|search| WS[ctx.webSearch]
    WS -->|按质量排序| P1[provider 1]
    WS -->|质量不足或失败| P2[provider 2]
    WS -->|继续尝试| P3[provider 3]
    P1 -->|SearchResult[]| WS
    P2 -->|SearchResult[]| WS
    P3 -->|SearchResult[]| WS
    WS -->|质量最高的结果| WT
    WT -->|文本结果| TR
    TR -->|tool result| AL
```

阅读方式：

- `ToolRegistry` 只负责注册和转发，不认识具体搜索服务商；
- `websearch/tool.ts` 负责参数校验和结果格式化；
- `ctx.webSearch` 负责注册、排序、调用和评分更新；
- 工具传入的 `provider` 会跳过排序，直接调用该 provider；
- 自动模式不会同时请求多个 provider。

## 3. 后端接口

`types.ts` 定义统一协议：

```ts
export interface SearchRequest {
  query: string
  count?: number
  /** 显式 provider；跳过质量排序。 */
  provider?: string
  signal?: AbortSignal
}

export interface SearchResult {
  title: string
  url: string
  snippet: string
  summary: string
  siteName?: string
  date?: string
  authority?: number
}

export interface SearchBackend {
  readonly name: string
  search(request: SearchRequest): Promise<SearchResult[]>
}

export class SearchError extends Error {
  readonly status: number | undefined
  readonly retryable: boolean
}
```

厂商字段统一转换成 `SearchResult`，由工具层格式化；工具和 Core 不接触厂商
原始 JSON。

## 4. 质量自适应选择

### 4.1 初始顺序

`WebSearchService` 的配置：

```yaml
provider: deepseek
fallback: tavily
```

初始候选顺序是：

1. `provider`；
2. `fallback`；
3. 其余已注册 provider，按注册顺序。

`provider` / `fallback` 只是初始偏好，不是永远固定的主备关系。

### 4.2 单次评分

每次成功搜索后，对结果计算 0–1 分：

| 维度 | 权重 | 说明 |
| --- | --- | --- |
| 可用结果数 | 0.40 | 有标题、http(s) URL 和摘要的结果数，目标为 `min(count, 10)` |
| 域名多样性 | 0.25 | 不同域名数，4 个及以上记满分 |
| 摘要长度 | 0.20 | 优先 `summary`，其次 `snippet`，160 字符记满分 |
| 查询词覆盖 | 0.15 | 结果标题/摘要包含查询词的比例；无空格的中文查询按二元组切分 |

评分是启发式规则，不做语义相关性判断，也不调用额外模型。

### 4.3 自动尝试

```text
按当前质量分从高到低排列 provider
逐个调用：
  成功 → 记录本次质量，保留目前质量最高的结果
        ≥ 0.75 → 停止，返回最高质量结果
        < 0.75 → 继续尝试下一个
  失败 → 降低该 provider 的质量分，继续尝试下一个
全部失败 → 抛出最后一个错误
```

规则：

- 每个 provider 保存一个运行平均分，首次分数等于该次结果质量；
- 失败一次扣 0.15，最低为 0；
- 下一次搜索从更新后的分数重新排序，因此差结果会降低该 provider 的优先级；
- 分数只保存在当前进程内，重启后重置；
- 自动模式遇到鉴权、参数等不可重试错误也会继续尝试其他 provider；只有全部
  provider 都失败时才抛错；
- 空结果数组是成功结果，质量为 0，会继续尝试下一个；
- 不做并发请求、结果合并、重试退避或熔断。

### 4.4 显式 provider

`provider` 参数不是 `auto` 时：

- provider 未注册 → 返回不可重试的 `SearchError`；
- provider 已注册 → 只调用它一次，不参与排序，不尝试其他 provider；
- 显式调用的结果仍会更新该 provider 的质量分，影响以后的 `auto` 排序。

工具 schema 的枚举由 `ctx.webSearch.list()` 在工具注册时生成。

## 5. DeepSeek Search 映射

### 5.1 请求

```json
{
  "query": "DeepSeek V4 模型 发布",
  "count": 10
}
```

请求 URL：

```text
{DEEPSEEK_BASE_URL}/v1/tools/search
```

默认 `https://api.deepseek.com/v1/tools/search`，鉴权使用
`Authorization: Bearer <DEEPSEEK_API_KEY>`。

### 5.2 响应

```json
{
  "results": [
    {
      "title": "DeepSeek V4 模型发布",
      "url": "https://example.com/deepseek-v4",
      "snippet": "短摘要",
      "summary": "长摘要",
      "site_name": "Example News",
      "date": "2026-06-01T00:00:00+00:00",
      "authority": 3
    }
  ]
}
```

映射规则：

- `snippet`、`summary` 原样保留，工具优先使用 `summary`；
- `site_name` → `siteName`；
- `site_name`、`date` 可能为 `null`；
- `authority` 为 `-1` 表示未知；
- 空结果数组是正常结果，不是错误。

Tavily 的请求和响应映射见 [tavily.md](tavily.md)；Serper 见
[serper.md](serper.md)。

## 6. 工具定义

```ts
{
  name: 'web_search',
  description: 'Search the web for candidate sources. Results are leads; use web_fetch to read and verify pages. auto prefers providers with better recent results; switch provider when results are missing or irrelevant.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      count: { type: 'integer', minimum: 1, maximum: 50 },
      provider: { type: 'string', enum: ['auto', 'deepseek', 'tavily', 'serper'] },
    },
    required: ['query'],
    additionalProperties: false,
  },
}
```

- `query`：搜索词，1–128 字符；
- `count`：返回条数，默认 10；
- `provider`：可选；`auto` 使用质量排序，其他值强制使用该已注册 provider。

站点、日期、权威度和摘要由后端归一化后返回，不作为工具参数。

## 7. 工具返回格式

```text
1. DeepSeek V4 模型发布
   URL: https://example.com/deepseek-v4
   Date: 2026-06-01T00:00:00+00:00
   Site: Example News
   Authority: 3
   Summary: DeepSeek 发布了 V4 模型……

2. ...
```

每条 `Summary` 最多保留 500 字符，超出时追加 `[summary truncated]`。正文证据
统一交给 `web_fetch`。

## 8. 配置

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

- id: web-search-serper
  name: web-search-serper
  config:
    apiKeyEnv: SERPER_API_KEY
    baseURLEnv: SERPER_BASE_URL
```

规则：

- `provider` 是初始首选，`fallback` 是初始次选；
- `fallback: none` 时只把 `provider` 放在初始首位；
- provider 插件从 `apiKeyEnv` / `baseURLEnv` 读取配置；
- DeepSeek 和 Tavily 缺少密钥会在启动时报错；
- Serper 是可选 provider，缺少 `SERPER_API_KEY` 时打印警告并跳过注册；
- 修改 preset 后需要重启 TUI，运行中的会话不会重新读取工具列表。

## 9. 错误处理

`SearchError` 携带 `status` 与 `retryable`，供日志和调用方诊断：

```ts
new SearchError(message, status, retryable)
```

常见分类：

- 网络错误、超时：可重试；
- `408`、`429`、`5xx`：可重试；
- `400`、`401`、`402`、`403`、`404`、`422` 等：不可重试；
- 本地查询为空、`count` 越界：不可重试。

自动模式不按 `retryable` 决定是否继续；任何 provider 失败都会降低其评分并
尝试下一个。显式 `provider` 时错误直接返回给工具层。

## 10. 测试

`test/websearch.test.ts` 使用本地 HTTP 服务，不访问真实 API：

- DeepSeek、Tavily、Serper 的请求 header/body 和结果映射；
- 工具输出包含 title、URL、date、authority 和截断后的 summary；
- 空 query、count 越界会被工具层拒绝；
- 低质量首选 provider 会继续调用次选，返回质量更高的结果；
- 下一次搜索会优先使用上次质量更高的 provider；
- 显式 provider 跳过排序，未知 provider 被拒绝；
- schema 的 provider enum 只包含 `auto` 和已注册 provider。

真实搜索只做手动 smoke test，不放进默认测试，避免网络和计费。

## 11. 暂不做

- 多后端结果聚合或去重；
- 多级 fallback 链、重试次数、退避和熔断；
- 搜索缓存或跨进程持久化质量分；
- 语义相关性评分或模型辅助重排；
- 搜索结果页面的自动抓取；
- 来源白名单执行；
- `ori_question` / `localization`；
- 真实 API 的 CI 测试。

## 12. 当前约定

- 标准 preset 注册 DeepSeek、Tavily、Serper，初始首选 DeepSeek、次选 Tavily；
- `auto` 按历史结果质量排序，质量阈值固定为 0.75；
- 显式 provider 跳过排序；provider 列表在工具注册时快照；
- `count` 默认 10，范围 1–50；Tavily 单次最多返回 20 条；
- 搜索只返回摘要，正文由 `web_fetch` 获取；每条摘要最多 500 字符；
- `query` 原样传给搜索后端，不在工具层解释 `site:`、`after:` 等语法。
