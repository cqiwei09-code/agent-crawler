# Web Search 工具设计

`web_search` 让模型搜索网页，并把不同厂商的 API 藏在 provider 插件里。
组合由 [standard.yml](../src/core/preset/standard.yml) 声明。

## 1. 目标

```text
ctx.webSearch  → 注册 provider、评分、排序、选 provider
web_search     → 校验参数、调用 ctx.webSearch、格式化结果
```

几条约定：

- 所有 provider 实现同一个 `SearchBackend` 接口；
- 工具名和参数不随厂商变化；
- 加一个 provider 只需要新增 `backends/*.ts` 和一行 preset；
- 搜索结果只是线索，正文交给 `web_fetch`；
- Core、AgentLoop 和 TUI 不知道具体用了哪家搜索服务。

## 2. 目录

```text
src/plugins/websearch/
├── README.md              # 使用方式和配置
├── service.ts             # ctx.webSearch
├── tool.ts                # 注册 web_search
├── types.ts               # SearchBackend / SearchRequest / SearchResult / SearchError
└── backends/
    ├── deepseek.ts
    ├── tavily.ts
    └── serper.ts
```

测试在 `test/websearch.test.ts`。

### 2.1 调用链

```text
AgentLoop
   │  ctx.tools.execute('web_search', args)
   ▼
ToolRegistry
   │
   ▼
websearch/tool.ts         参数校验、格式化结果
   │  ctx.webSearch.search(request)
   ▼
ctx.webSearch             评分、排序、选 provider
   │
   ├──▶ deepseek
   ├──▶ tavily
   └──▶ serper
```

数据是逐层返回的：provider 返回 `SearchResult[]`，`ctx.webSearch` 决定用哪份，
工具层再转成文本给模型。工具层只认 `ctx.webSearch`，不 import 任何 provider。

## 3. 后端接口

```ts
export interface SearchRequest {
  query: string
  count?: number
  provider?: string      // 指定后跳过排序
  category?: string      // 统计用的查询类别
  strategy?: 'cascade' | 'parallel'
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

各厂商的原始 JSON 在 provider 里转换成 `SearchResult`。工具层和 Core 看不到
厂商字段。

## 4. 怎么选 provider

### 4.1 初始顺序

preset 里配置：

```yaml
provider: deepseek
fallback: tavily
```

候选顺序是：

1. `provider`
2. `fallback`
3. 其余已注册 provider，按注册顺序

这两个值只是起点，后面会被学习结果调整。

### 4.2 单次评分

每次成功搜索后，给结果打一个 0–1 的分数：

| 维度 | 权重 | 怎么算 |
| --- | --- | --- |
| 可用结果数 | 0.40 | 有标题、http(s) URL 和摘要的条数，目标 `min(count, 10)` |
| 域名多样性 | 0.25 | 不同域名数，4 个以上满分 |
| 摘要长度 | 0.20 | 优先 `summary`，其次 `snippet`，160 字符满分 |
| 查询词覆盖 | 0.15 | 标题和摘要里出现查询词的比例 |

中文这类没有空格的查询，按相邻两个字切开再算覆盖率。

这只是启发式规则，不判断语义相关性，也不额外调用模型。

### 4.3 两种策略

`auto` 模式有两种做法，preset 的 `strategy` 或单次调用的 `strategy` 参数决定：

| 策略 | 做法 | 请求数 |
| --- | --- | --- |
| `cascade`（默认） | 逐个尝试，够好就停 | 1 到 N |
| `parallel` | 同时调用全部，合并去重 | N |

#### cascade

```text
按分数从高到低排列 provider
逐个调用：
  成功 → 记录质量，保留当前最好的结果
        分数 ≥ 0.75 → 停止并返回
        分数 < 0.75 → 继续下一个
  失败 → 扣分，继续下一个
全部失败 → 抛出最后一个错误
```

补充规则：

- 每个 provider 有一个运行平均分，第一次就等于本次质量分；
- 失败一次扣 0.15，最低 0；
- 下次搜索按新分数重新排序，差结果会自动往后排；
- 鉴权错误、参数错误这类不可重试失败也会继续尝试下一家；
- 空结果算成功但质量为 0，会继续下一个。

#### parallel

```text
按分数排列 provider
同时调用全部 provider
按 provider 顺序、逐条交错合并
  URL 重复（小写比较）→ 只保留第一次出现
  某家失败 → 记录，不影响其他家
全部失败 → 抛出最后一个错误
合并结果截断到 count
```

要点：

- 分数高的 provider 排前面，它的结果也排在前面；
- 交错合并让每家都有机会进入前几条，不会被一家占满；
- 返回文本会附一行 `[merged: deepseek 8 · tavily 6 · serper 6]`；
- 请求数和计费是 cascade 的 N 倍，延迟取决于最慢的一家。

单次调用可以用 `strategy: "cascade"` 覆盖 preset 的默认值。

### 4.4 跨会话经验

经验沉淀交给通用的 [tool-memory](tool-memory.md) 插件。`web_search` 上报
`option=provider`、`category=查询类别`，排序时优先用 memory 里的学习分数。
没挂载 `tool-memory` 时退回进程内学习。

TUI 的 `/status` 会显示各类别的有效率和调用次数；返回文本末尾也有一行
`[stats: <category>]`。

### 4.5 显式 provider

`provider` 参数不是 `auto` 时：

- 未注册 → 返回不可重试的 `SearchError`；
- 已注册 → 只调它一次，不排序，不尝试其他家；
- 结果仍会更新质量分和经验统计。

工具 schema 的枚举由 `ctx.webSearch.list()` 在注册工具时生成。

### 4.6 Provider 总表

| provider | 说明 | 密钥 |
| --- | --- | --- |
| `deepseek` | DeepSeek Search | `DEEPSEEK_API_KEY` |
| `tavily` | Tavily Search | `TAVILY_API_KEY` |
| `serper` | Serper Search | `SERPER_API_KEY`（可选） |

Serper 是可选的：没有 `SERPER_API_KEY` 时插件在 stderr 打一行提示然后跳过，
preset 仍能启动。DeepSeek 和 Tavily 缺密钥会直接启动失败。

## 5. DeepSeek Search 映射

### 5.1 请求

```text
POST {DEEPSEEK_BASE_URL}/v1/tools/search
Authorization: Bearer <DEEPSEEK_API_KEY>
```

```json
{
  "query": "AI Agent",
  "max_results": 10
}
```

### 5.2 响应

```json
{
  "results": [
    {
      "title": "示例标题",
      "url": "https://example.com/article",
      "snippet": "摘要",
      "summary": "更长的摘要",
      "site_name": "Example",
      "date": "2026-06-01T00:00:00+00:00",
      "authority": 3
    }
  ]
}
```

映射规则：

- `results[].title/url/snippet/summary` 直接对应 `SearchResult`；
- `site_name` → `siteName`；
- `date` 缺失时不填；
- `authority` 为 `-1` 表示未知；
- 空数组是正常结果，不是错误。

Tavily 见 [tavily.md](tavily.md)，Serper 见 [serper.md](serper.md)。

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
      category: { type: 'string', enum: ['auto', 'general', 'academic', 'news', 'code', 'product'] },
      strategy: { type: 'string', enum: ['auto', 'cascade', 'parallel'] },
    },
    required: ['query'],
    additionalProperties: false,
  },
}
```

- `query`：1–128 字符；
- `count`：默认 10；
- `provider`：`auto` 走排序，其他值强制用指定 provider；
- `category`：`auto` 用关键词猜，其他值指定统计类别；
- `strategy`：`auto` 用 preset 配置，`cascade` 逐个试，`parallel` 同时调。

## 7. 返回格式

```text
1. DeepSeek V4 模型发布
   URL: https://example.com/deepseek-v4
   Date: 2026-06-01T00:00:00+00:00
   Site: Example News
   Authority: 3
   Summary: DeepSeek 发布了 V4 模型……

2. ...
```

每条 `Summary` 最多 500 字符，超出会加 `[summary truncated]`。正文交给
`web_fetch`。

有统计记录时，末尾会多一行：

```text
[stats: academic] deepseek 89%/12 · tavily 76%/8
```

## 8. 配置

```yaml
- id: tool-memory
  name: tool-memory
  config:
    file: default

- id: web-search-service
  name: web-search-service
  config:
    provider: deepseek
    fallback: tavily
    strategy: parallel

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

- `provider` 是首选，`fallback` 是次选；
- `strategy` 是 `auto` 的默认策略；
- `fallback: none` 时只把 `provider` 放在第一位；
- provider 插件从 `apiKeyEnv` / `baseURLEnv` 读配置；
- DeepSeek、Tavily 缺密钥启动失败，Serper 缺密钥只跳过；
- 改完 preset 要重启 TUI，运行中的会话不会重新读取。

## 9. 错误处理

`SearchError` 带 `status` 和 `retryable`：

- 网络错误、超时：可重试；
- `408`、`429`、`5xx`：可重试；
- `400`、`401`、`402`、`403`、`404`、`422`：不可重试；
- 查询为空、`count` 越界：不可重试。

`cascade` 不看 `retryable`，任何失败都会继续下一家。显式 `provider` 时错误
直接返回。

## 10. 测试

`test/websearch.test.ts` 用本地 HTTP 服务，不访问真实 API：

- 三家 provider 的请求头和 body、结果映射；
- 输出里的 title、URL、date、authority 和截断；
- 空 query、count 越界被拒绝；
- 低质量首选会继续调用次选；
- 下次搜索优先用质量更高的 provider；
- 显式 provider 跳过排序，未知 provider 被拒绝；
- `parallel` 同时调用全部、按 URL 去重、单家失败不影响整体；
- 默认策略是 `cascade`；
- memory 中的历史有效率会改变顺序；
- 重复查询标记为 `retried`。

真实搜索只做手动 smoke test，不进默认测试。

## 11. 暂不做

- 多后端结果的语义重排（`parallel` 只按 URL 去重）；
- 多级 fallback 链、退避和熔断；
- 搜索缓存；
- 语义相关性评分或模型重排；
- 自动抓取搜索结果页；
- 来源白名单。

## 12. 当前约定

- 标准 preset 注册 DeepSeek、Tavily、Serper，默认 `strategy: parallel`；
- bench preset 同样使用 `strategy: parallel`（tavily + serper + deepseek），
  以一轮高召回减少总轮次与 Token；
- 显式 provider 跳过排序，provider 列表在注册工具时快照；
- 工具只依赖 `ctx.webSearch`，不 import provider；
- Core 不感知搜索服务商。
