# Web Fetch 工具设计

`web_fetch` 把一个 URL 变成可读正文，`web_fetch_many` 批量处理多个 URL。
四个 provider 按链式顺序尝试，组合由
[standard.yml](../src/core/preset/standard.yml) 声明。

## 1. 目标

```text
ctx.webFetch   → 注册 provider、选 provider、链式 fallback
web_fetch      → 单页参数校验、调用、截断、格式化
web_fetch_many → 批量抓取、逐 URL 错误隔离、按行过滤
```

几条约定：

- 所有 provider 实现同一个 `FetchBackend` 接口；
- 工具名和参数不随厂商变化；
- 可重试错误才切下一个后端；
- 模型可以显式选 provider，比如需要分页链接时选 `http`；
- 批量工具只做有限次顺序抓取，不做队列或调度；
- 厂商字段不原样暴露给模型；
- Core 的 `ctx.tools` 和 Agent Loop 不需要改。

## 2. 为什么放在 plugins

`src/core/tools/registry.ts` 只负责注册、schema 和执行。抓取涉及请求、鉴权、
响应映射和 fallback，都属于具体能力，不放进 Core。

## 3. 目录

```text
src/plugins/web-fetch/
├── README.md              # 使用方式和配置
├── service.ts             # ctx.webFetch
├── tool.ts                # 注册 web_fetch / web_fetch_many
├── types.ts               # FetchBackend / FetchResult / FetchError / URL 校验
├── fallback.ts            # 按顺序尝试多个 provider
├── http.ts                # 直接 HTTP provider
└── backends/
    ├── deepseek.ts
    ├── tavily.ts
    └── serper.ts
```

测试在 `test/web-fetch.test.ts`。

### 3.1 调用链

```text
AgentLoop
   │  ctx.tools.execute('web_fetch', args)
   ▼
ToolRegistry
   │
   ▼
web-fetch/tool.ts         参数校验、截断、格式化
   │  ctx.webFetch.fetch(request)
   ▼
ctx.webFetch              组装链、按顺序尝试
   │
   ├─ 1 ▶ deepseek ── 失败且可重试 ──┐
   │                                  │
   ├─ 2 ▶ tavily   ◀──────────────────┘
   │
   ├─ 3 ▶ serper
   │
   └─ 4 ▶ http
```

一次抓取只会有一个后端成功返回，成功后立即停止。

### 3.2 模块依赖

`service.ts` 只依赖 `fallback.ts`、`types.ts` 和可选的 `tool-memory`。
四个 provider 各自 import `types.ts` 和 Node 的 `fetch`，互不依赖。

## 4. 后端接口

```ts
export interface FetchRequest {
  url: string
  provider?: string      // 指定后跳过链
  signal?: AbortSignal
}

export interface FetchResult {
  url: string
  title: string
  content: string
  pagination?: { next?: string; last?: string }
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

`url` 是后端能确认的最终地址。`content` 是后端自己的格式：DeepSeek、Tavily、
Serper 返回 Markdown 或纯文本，HTTP 返回去掉标签的纯文本。

`pagination` 只有能读原始 HTML 的 HTTP 后端会填。

## 5. DeepSeek Fetch

### 5.1 请求

```text
POST {DEEPSEEK_BASE_URL}/v1/tools/fetch
Authorization: Bearer <DEEPSEEK_API_KEY>
```

```json
{ "url": "https://example.com/article" }
```

### 5.2 响应

```json
{
  "title": "示例标题",
  "content": "# 标题\n\n正文……"
}
```

映射规则：

- `title` → `FetchResult.title`；
- `content` → `FetchResult.content`；
- 正文为空 → 抛可重试 `FetchError`，让链继续；
- 返回 404 → 视为"这家读不到"，可重试；
- 不解析 HTML 分页。

## 6. Tavily Extract

```text
POST {TAVILY_BASE_URL}/extract
Authorization: Bearer <TAVILY_API_KEY>
```

```json
{
  "urls": "https://example.com/article",
  "extract_depth": "basic",
  "include_images": false
}
```

映射规则：

- `results[0].raw_content` → `content`；
- `results[0].url` → `url`，缺失时用请求 URL；
- 第一个一级标题（`# `）→ `title`，忽略 `##` 等低级标题；
- HTTP 200 但正文为空、或只返回 `failed_results` → 可重试 `FetchError`；
- 不解析 HTML 分页。

为什么只认一级标题：真实抓 Wikipedia 时，正文前会有 `## Contents` 导航。
按"第一个 Markdown 标题"取会把 `Contents` 当成页面标题。

详见 [tavily.md](tavily.md)。

## 7. Serper Scrape

```text
POST {SERPER_SCRAPE_BASE_URL}
X-API-KEY: <SERPER_API_KEY>
```

```json
{ "url": "https://example.com/article", "includeMarkdown": true }
```

`markdown` 是可选字段，必须显式请求；否则通常只返回 `text`。

映射规则：

- `markdown` 优先，其次 `text` → `content`；
- `metadata.title` / 顶层 `title` / 第一个一级标题 → `title`；
- `metadata.url` → `url`，缺失时用请求 URL；
- 正文为空 → 可重试 `FetchError`；
- 不解析 HTML 分页。

Serper 是可选 provider：没有 `SERPER_API_KEY` 时在 stderr 打一行提示并跳过，
preset 仍能启动。详见 [serper.md](serper.md)。

## 8. HTTP 后端

直接 `GET` 目标 URL，不依赖第三方 API，也不需要密钥。

- 只处理静态 HTML 和纯文本；
- 正文上限 2 MiB，超时 20 秒；
- 提取 `<title>`、去掉标签的正文、`Next page` / `Last page` 链接；
- 能识别反爬挑战页，错误信息里会注明。

这是唯一能给出分页链接的后端，也是链的最后一环。

## 9. Provider 总表

| provider | 用途 | 链位置 | 密钥 |
| --- | --- | --- | --- |
| `tavily` | Tavily Extract | 第 1 位 | `TAVILY_API_KEY` |
| `firecrawl` | Firecrawl Scrape（JS 渲染、去导航） | 第 2 位 | `FIRECRAWL_API_KEY`（可选，缺省走 Keyless） |
| `deepseek` | DeepSeek Fetch | 第 3 位 | `DEEPSEEK_API_KEY` |
| `http` | 直接 HTTP、HTML 转文本、分页链接 | 第 4 位 | 无 |
| `serper` | Serper Scrape | 第 5 位 | `SERPER_API_KEY` |

### 9.1 实测延迟与正文完整度（2026-12-03）

5 个页面，每页每后端跑 3 次取中位数：

| 后端 | 中位耗时 | 中位正文 | 可用率 |
| --- | --- | --- | --- |
| `deepseek` | 130ms | 3689 | 12/15 |
| `http` | 253ms | 5870 | 12/15 |
| `tavily` | 660ms | 6121 | **15/15** |
| `serper` | 2584ms | 5298 | 15/15 |

单页对比（正文占比，以最全的为 100%）：

| 页面 | `http` | `deepseek` | `tavily` |
| --- | --- | --- | --- |
| Tavily API 文档 | 13198（14%） | 83366（90%） | 92968（100%） |
| Wikipedia | 0（失败） | 0（失败） | 89785 |
| 起点移动版章节 | 2876（93%） | 3082（100%） | 2653（86%） |

结论：

- `tavily` 成功率最高、正文最全，所以排第一；
- `deepseek` 最快（约 130ms），但和 `http` 一样在 JavaScript 站点上返回空；
- `serper` 明显慢（2.6 秒）且正文偏少，排最后；
- 快不等于全：同一页面不同后端正文量可能相差 7 倍。

### 9.2 Firecrawl 实测（2026-12-07，Keyless 模式）

| 页面 | 耗时 | 正文 |
| --- | --- | --- |
| example.com | 953ms | 959 |
| nodejs.org/en/about | 1028ms | 5791 |
| Wikipedia（JS 重） | 4420ms | 692714 |
| 起点移动版章节 | 8406ms | 5033 |

- Keyless 无需密钥，按 IP 限次，适合开发；
- 对 JS 渲染页也能拿到正文，但比 Tavily 慢；
- 返回的 Markdown 会保留页内链接（`[Skip to content](...)`），正文可能夹杂导航。

`tool-memory` 会按站点类别和延迟继续调整这个顺序，配置顺序只是起点。

## 10. 链式 fallback

```text
按 provider + fallbacks 顺序逐个尝试
  成功且正文 ≥ 800 字符 → 立即返回
  成功但正文不足 → 记为候选，继续下一个
  可重试失败 → 下一个
  不可重试失败 → 直接报错
全部尝试完 → 返回最长的候选，或最后一个错误
```

关键点：

- 串行，不是并发；一次抓取最多一个后端成功返回；
- 正文够长就停；正文偏短会继续尝试，最后取最长的那个；
- 显式 `provider` 只调那一个，不进链；
- `fallbacks` 重复的 provider 只保留第一次。

什么算可重试：

| 情况 | 是否继续 |
| --- | --- |
| 网络错误、超时 | 继续 |
| `408`、`429`、`5xx` | 继续 |
| 返回非法 JSON | 继续 |
| 返回 200 但正文为空 | 继续 |
| DeepSeek 返回 404 | 继续 |
| `400`、`401`、`402`、`403` | 中断 |
| 其他后端返回 404 | 中断 |

DeepSeek 的 404 是特例：它的含义是"这家读不到这个页面"，不代表 URL 无效。
实测抓 Wikipedia 时 DeepSeek 返回 404，Tavily 能正常抓到，所以 404 在这里
按可重试处理。

挂载 [tool-memory](tool-memory.md) 时，每次抓取都会记录成功/失败；链顺序按
站点类别（`wiki` / `code` / `news` / `docs` / `general`）的学习分数重排。

`useful` 由 `isUsefulContent()` 判定，是形状检查而不是质量判断：

- 去空白后正文少于 200 字符 → 判为失败（空壳页）；
- 命中挑战页/反爬关键词（`captcha`、`enable javascript`、`安全验证` 等）→ 判为失败；
- 其余记为成功。

旧的判定是"内容非空"，会把只返回导航栏的 JavaScript 空壳页算成成功，
导致慢后端（如 Serper Scrape，平均约 7.9 秒）的分数虚高并被排到链首。
判定仍然保守：它只排除明显不是目标正文的页面，不判断语义相关性。

## 11. 工具定义

### 11.1 `web_fetch`

```ts
{
  name: 'web_fetch',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      max_chars: { type: 'integer' },
      provider: { type: 'string', enum: ['auto', 'deepseek', 'tavily', 'serper', 'http'] },
    },
    required: ['url'],
    additionalProperties: false,
  },
}
```

输出：

```text
URL: https://example.com/article
Title: 示例标题
Next page: https://example.com/article?page=2
Last page: https://example.com/article?page=23

正文……
```

### 11.2 `web_fetch_many`

- 1–10 个 URL，批内并发 2（结果保持输入顺序）；
- 每个 URL 独立 try/catch，单个失败不影响其他；
- 与 `web_fetch` 共用按 `provider+url` 键的页面缓存（上限 60 页，LRU）；
- `filter` 按行过滤，返回匹配行和上一行，并统计匹配数。

```text
URL: https://example.com/page/1
Title: 第 1 页
Matches: 3

匹配到的行……

---

URL: https://example.com/page/2
ERROR: HTTP 404 ...
```

## 12. 配置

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
```

规则：

- `provider` 是第一个尝试的，`fallbacks` 按顺序跟在后面；
- `fallbacks` 为空时不建链；
- provider 从 `apiKeyEnv` / `baseURLEnv` 读配置；
- `web-fetch-http` 不需要密钥；
- Serper 缺密钥时警告并跳过；
- 显式 `provider` 不触发 fallback；
- 改完 preset 要重启 TUI。

## 13. 错误处理

所有 provider 统一转换成 `FetchError`，带 `status` 和 `retryable`。
`web_fetch_many` 在工具层隔离错误：单个 URL 失败只写进它自己的 `ERROR:`
段落，其他 URL 继续。

## 14. 测试

`test/web-fetch.test.ts` 用本地 HTTP 服务：

- 四个 provider 的请求头和 body、结果映射；
- 空正文视为可重试；
- DeepSeek 404 可重试，链继续；
- 链式顺序、不可重试中断；
- `fallbacks` 全部失败时返回最后一个错误；
- 显式 provider 不进链；
- HTTP 后端的 HTML 提取、分页链接、反爬页识别；
- `web_fetch_many` 的过滤、逐 URL 错误、参数校验；
- tool-memory 记录成功/失败、按学习结果重排。

真实站点只做手动 smoke test，不进默认测试。

## 15. 暂不做

- 多后端并发抓取或内容择优；
- 自动重试、退避、熔断；
- 跟随分页；
- 队列、去重、调度；
- 处理 PDF、图片、需要 JS 渲染的页面。

## 16. 当前约定

- 标准 preset 按 Tavily → Firecrawl → DeepSeek → HTTP → Serper 链式尝试；
- bench preset 只保留单后端 Firecrawl（`fallbacks: []`、`timeoutMs: 30000`），
  零密钥时降级为单后端 `http`，其余抓取后端在 bench 下禁用；
- 可重试错误或正文不足 800 字符时前进到下一个后端；
- 显式 provider 跳过链；
- `web_fetch` / `web_fetch_many` 共享页面缓存，批内并发为 2；
- 工具只依赖 `ctx.webFetch`，不 import provider。
