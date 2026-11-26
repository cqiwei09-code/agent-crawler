# Web Search 工具设计

> 当前实现：搜索能力拆成 `ctx.webSearch`、DeepSeek/Tavily provider 和
> `web_search` 工具；provider 选择与 fallback 由
> [src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明，
> 单次调用也可显式指定 provider。

## 1. 目标

提供一个面向模型的 `web_search` 工具。provider 与工具分离：

```text
ctx.webSearch  → provider 注册、选择和 fallback
web_search     → 参数校验、调用 ctx.webSearch、格式化结果
```

当前标准 preset 使用 DeepSeek Search 作为主 provider，Tavily 作为可重试错误
的 fallback。两套 HTTP 协议分别见 [tavily.md](tavily.md) 和本文 DeepSeek
映射章节。

设计要求：

- 使用统一的 `SearchBackend` 接口；
- 工具名和参数不随后端变化；
- 保留继续增加搜索后端的能力；
- 主后端遇到可重试错误时，可自动切到另一个后端；
- 单次调用可显式指定 provider，用于某个引擎结果缺失或无关时换引擎重试；
- 不聚合多个后端的结果；
- 工具结果只作为候选来源，正文证据继续由 `web_fetch` 获取；
- Core 的 `ctx.tools` 注册表和 Agent Loop 不需要修改。

`web_fetch` 使用同一套 provider + fallback 结构，设计见
[web-fetch.md](web-fetch.md)。

## 2. 为什么放在 plugins

`src/core/tools/registry.ts` 只负责工具注册、schema 投影和执行；搜索服务商
的请求、鉴权、响应映射和 fallback 属于具体能力，不放进 Core。

Web Search 包含以下独立职责：

- DeepSeek Search 和 Tavily 请求/响应；
- 后端选择和组合；
- 错误分类与 fallback；
- 单元测试和独立文档。

因此实现放在：

```text
src/plugins/websearch/
```

`src/tools` 继续放不依赖多后端的简单工具；旧的单文件
`src/tools/web-search.ts` 已删除。

## 3. 目录

```text
src/plugins/websearch/
├── README.md              # 使用方式和配置
├── service.ts             # ctx.webSearch：provider 注册、选择和 fallback
├── tool.ts                # 注册 web_search
├── types.ts               # SearchBackend / SearchRequest / SearchResult / SearchError
├── fallback.ts            # 可重试错误时切换 provider
└── backends/
    ├── deepseek.ts        # DeepSeek Search provider 插件
    └── tavily.ts          # Tavily Search provider 插件
```

测试放在现有测试目录：

```text
test/websearch.test.ts
```

不建立 `tests/plugins/websearch/`，因为本项目当前统一使用根目录 `test/`。

### 3.1 运行时架构

```mermaid
flowchart LR
    AL[AgentLoop] -->|schemas / execute| TR[ToolRegistry]
    TR -->|找到 web_search| WT[websearch/tool.ts]
    WT -->|搜索请求| WS[ctx.webSearch]
    WS -->|主 provider| P[DeepSeek 或 Tavily]
    WS -->|可重试错误| S[另一个 provider]
    P -->|JSON| SR[SearchResult 数组]
    S -->|JSON| SR
    SR --> WT
    WT -->|文本结果| TR
    TR -->|tool result| AL
    AL -->|append tool/result| SS[(Session)]
    AL -->|deriveMessages| LLM[LLM 请求]
    AL -->|web_fetch| WF[web_fetch 工具]
```

阅读方式：

- 实线箭头表示调用方向。
- `ToolRegistry` 只负责注册和转发，不认识具体搜索服务商。
- `websearch/tool.ts` 负责参数校验和结果格式化。
- `ctx.webSearch` 负责 provider 选择和 fallback；工具传入的 `provider` 会
  跳过 fallback 直接调用该 provider。
- fallback 只在主 provider 失败且错误可重试时发生；不会同时请求两个 provider。
- `web_fetch` 是独立工具，用来把候选来源变成正文证据。

### 3.2 模块依赖图

```mermaid
flowchart TD
    subgraph Composition[组合根]
        M[src/main.ts]
    end

    subgraph Core[Core]
        R[core/tools/registry.ts]
    end

    subgraph Tools[Tool Plugins]
        F[plugins/web-fetch]
    end

    subgraph Websearch[Websearch Plugin]
        W[websearch/tool.ts]
        S[websearch/service.ts]
        T[websearch/types.ts]
        FB[fallback.ts]
        D[backends/deepseek.ts]
        V[backends/tavily.ts]
    end

    M --> R
    M --> P[app/preset-resolver.ts]
    P --> S
    P --> W
    P --> D
    P --> V
    P --> F
    W -->|ctx.webSearch.search| S
    S --> FB
    S --> D
    S --> V
    FB --> T
    R -.->|ctx.tools| W
    F -.->|ctx.tools| R
```

依赖约束：

| 关系 | 允许 |
| --- | --- |
| `main.ts → preset` | 是，组合根挂载 preset |
| `preset-resolver → websearch` | 是，resolver 负责模块映射 |
| `websearch → core/tools/registry.ts` | 否，不能直接 import |
| `websearch → ctx.tools` | 是，通过 Cordis 服务注册工具 |
| `core/tools → websearch` | 否，Core 不认识具体搜索 |
| `websearch/tool.ts → backends/*` | 否，工具只依赖 `ctx.webSearch` |
| `service.ts → backends/*` | 通过 provider 注册，不直接 import 具体模块 |
| 旧 `src/tools/web-search.ts` | 已迁移删除 |

### 3.3 后端抽象图

```mermaid
classDiagram
    class SearchBackend {
        <<interface>>
        +string name
        +search(SearchRequest) SearchResult[]
    }

    class DeepSeekBackend {
        +name = "deepseek"
        +search(SearchRequest)
    }

    class TavilyBackend {
        +name = "tavily"
        +search(SearchRequest)
    }

    class FallbackSearchBackend {
        +name = "fallback"
        -SearchBackend primary
        -SearchBackend secondary
        +search(SearchRequest)
    }

    class SearchRequest {
        +string query
        +number count
        +string provider
        +AbortSignal signal
    }

    class SearchResult {
        +string title
        +string url
        +string snippet
        +string summary
        +string siteName
        +string date
        +number authority
    }

    SearchBackend <|.. DeepSeekBackend
    SearchBackend <|.. TavilyBackend
    SearchBackend <|.. FallbackSearchBackend
    FallbackSearchBackend --> SearchBackend : primary / secondary
    DeepSeekBackend --> SearchRequest
    DeepSeekBackend --> SearchResult
    TavilyBackend --> SearchRequest
    TavilyBackend --> SearchResult
```

`FallbackSearchBackend` 本身也实现 `SearchBackend`，因此工具层只看到一个
后端，不需要知道是否启用了 fallback。

## 4. 后端接口

`types.ts` 定义统一协议：

```ts
export interface SearchRequest {
  query: string
  count?: number
  /** Explicit registered provider; bypasses the primary/fallback pair. */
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

第一版不把厂商字段原样暴露给模型；统一转换成 `SearchResult`，由工具层负责
格式化为文本。

## 5. DeepSeek Search 映射

### 5.1 请求

```json
{
  "query": "DeepSeek V4 模型 发布",
  "count": 10
}
```

字段：

| DeepSeek | 我们的字段 | 说明 |
| --- | --- | --- |
| `query` | `query` | 1–128 Unicode 字符，不能全为空白 |
| `count` | `count` | 1–50，默认 10 |
| `ori_question` | 暂不传 | 工具没有当前用户问题上下文 |
| `localization` | 暂不传 | 第一版不做 IP 本地化 |

请求 URL 由：

```text
DEEPSEEK_BASE_URL + /v1/tools/search
```

组成，默认 `https://api.deepseek.com/v1/tools/search`。

### 5.2 响应

DeepSeek 返回：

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

Tavily 的请求和响应映射见 [tavily.md](tavily.md)。

## 6. 工具定义

插件通过 `ctx.tools.register()` 注册：

```ts
{
  name: 'web_search',
  description: 'Search the web for candidate sources. Results are leads; use web_fetch to read and verify pages. Switch provider when results are missing or irrelevant.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      count: { type: 'integer', minimum: 1, maximum: 50 },
      provider: { type: 'string', enum: ['auto', 'deepseek', 'tavily'] },
    },
    required: ['query'],
    additionalProperties: false,
  },
}
```

模型侧参数保持简单：

- `query`：搜索词；
- `count`：返回条数，默认 10；
- `provider`：可选，`auto` 使用主/备配置，其他值强制使用该已注册 provider；
  provider 列表在工具注册时从 `ctx.webSearch.list()` 生成。

站点、日期、权威度和摘要由后端归一化后返回，不作为工具参数。

## 7. 工具返回格式

返回编号文本，便于模型引用：

```text
1. DeepSeek V4 模型发布
   URL: https://example.com/deepseek-v4
   Date: 2026-06-01T00:00:00+00:00
   Site: Example News
   Authority: 3
   Summary: DeepSeek 发布了 V4 模型……

2. ...
```

每条 `Summary` 最多保留 500 字符，超出时追加 `[summary truncated]`。
正文证据统一交给 `web_fetch`，搜索工具不再返回页面全文。

注意：

- `snippet` 可以省略，避免和 `summary` 重复；
- 明确告诉模型“搜索结果是候选来源，不是最终证据”；
- 来源去重和证据核验交给 Agent/后续 `web_fetch`。

## 8. 配置

provider 选择与 fallback 由 [src/core/preset/standard.yml](../src/core/preset/standard.yml) 声明：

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

- `provider` 是主搜索 provider；
- `fallback: none` 时不创建备用 provider；
- provider 插件从 `apiKeyEnv` / `baseURLEnv` 指定的环境变量读取配置；
- `SEARCH_PROVIDER` / `SEARCH_FALLBACK` 不再是运行时配置项；
- 修改 preset 后需要重启 TUI，运行中的会话不会重新读取工具列表。

## 9. 错误与 fallback

DeepSeek Search 使用 OpenAI-compatible 错误格式：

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

后端把 HTTP/网络错误转换成 `SearchError`，并标记是否可重试：

- `400`：请求参数错误，不可重试；
- `401`：API Key 缺失或无效，不可重试；
- `402`：余额不足，不可重试；
- `429`：QPS 限制，可重试；
- `408`、`5xx`：下游超时/服务端错误，可重试；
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

显式 `provider` 的处理顺序更简单：校验该 provider 已注册后直接调用，
不经过主/备配置，也不触发 fallback。没有指定或值为 `auto` 时才使用上面的
primary/fallback 规则。

## 10. 测试

### `test/websearch.test.ts`

使用本地 HTTP 服务，不访问真实 API：

- DeepSeek 请求 Authorization 和 body 字段正确；
- DeepSeek `results` 映射为 `SearchResult`；
- 工具输出包含 title、URL、date、authority 和截断后的 summary；
- 空 query、count 越界会被工具层拒绝；
- Tavily 请求 header、body 和 `max_results` 截断正确；
- Tavily 结果映射正确；
- 主后端可重试失败时切换到备用后端；
- 不可重试错误不会触发 fallback；
- 显式 provider 跳过 primary/fallback，未知 provider 被拒绝；
- schema 的 provider enum 只包含 `auto` 和已注册 provider。

真实搜索只做手动 smoke test，不放进默认测试，避免网络和计费。

## 11. 迁移状态

已完成：

1. 新建 `service.ts`，提供 `ctx.webSearch`。
2. DeepSeek/Tavily 后端改为 provider 插件，注册到 `ctx.webSearch`。
3. `tool.ts` 只负责 `web_search`，不再选择 provider。
4. `src/core/preset/standard.yml` 声明 service、provider 和工具。
5. `main.ts` 通过 preset loader 挂载插件，不再直接 import websearch。
6. 删除旧的 `index.ts` 和 `src/tools/web-search.ts`。
7. 更新 README、AGENTS、module-dependencies 和 websearch README。
8. 增加 preset 测试、本地 DeepSeek/Tavily 和 fallback 测试。

## 12. 暂不做

- 多后端结果聚合；
- 多级 fallback 链、重试次数、退避和熔断；
- 搜索结果页面的自动抓取；
- 来源白名单执行；
- 搜索结果缓存；
- `ori_question` / `localization`；
- 真实 API 的 CI 测试。

## 13. 当前约定

- 当前标准 preset 使用 DeepSeek 主搜索、Tavily fallback；
- provider 选择与 fallback 由 `src/core/preset/standard.yml` 控制；
- 单次调用可用 `provider` 跳过 fallback 换引擎，provider 列表在工具注册时快照；
- `count` 默认 10，范围 1–50；Tavily 单次最多返回 20 条；
- 搜索只返回摘要，正文由 `web_fetch` 获取；每条摘要最多 500 字符；
- `query` 原样传给搜索后端，不在工具层解释 `site:`、`after:` 等语法。
