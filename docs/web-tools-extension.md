# Web 搜索与抓取扩展：Serper、Tavily 与质量自适应

> 状态：已实现。本文记录本轮 Web 工具扩展的目标、结构、质量排序规则、
> 配置和验证边界；具体 provider 的请求映射分别见
> [websearch.md](websearch.md)、[web-fetch.md](web-fetch.md)、
> [tavily.md](tavily.md) 和 [serper.md](serper.md)。

## 1. 目标

本轮扩展解决三件事：

1. 在现有 DeepSeek 搜索之外，接入 Tavily Search 和 Serper Search；
2. `web_search` 不再固定按主/备顺序调用，而是根据最近检索结果的质量调整
   provider 优先级；
3. 为 `web_fetch` 增加 Tavily Extract 和 Serper Scrape，使搜索和抓取都能
   复用同一份服务商密钥。

约束：

- 具体服务商留在自己的插件内，`ctx.tools` 和 Agent Loop 不感知服务商；
- 不引入新的依赖、数据库或持久化评分；
- 缺少 Serper 密钥时不阻塞标准 preset，但必须给出可见提示；
- Fetch 的 fallback 语义保持可重试错误触发，不因为本轮改动变成质量路由。

## 2. 总体结构

```text
web_search tool
  └── ctx.webSearch
        ├── 质量评分与排序
        ├── deepseek
        ├── tavily
        └── serper（配置密钥后注册）

web_fetch / web_fetch_many tool
  └── ctx.webFetch
        ├── deepseek（auto 主 provider）
        ├── http（auto 可重试 fallback）
        ├── tavily（显式 provider）
        └── serper（显式 provider，配置密钥后注册）
```

`src/core/preset/standard.yml` 只声明插件和配置；provider 的 HTTP 请求、响应
映射和错误分类都在插件内部。插件通过 `ctx.effect()` 注册能力，卸载时自动
移除。

## 3. Web Search 质量自适应

### 3.1 初始顺序

`web-search-service` 的配置决定初始首选和次选：

```yaml
- id: web-search-service
  name: web-search-service
  config:
    provider: deepseek
    fallback: tavily
```

排序规则：

1. 配置的 `provider`；
2. 配置的 `fallback`；
3. 其余已注册 provider，按注册顺序。

没有历史评分时，所有 provider 使用默认质量 `0.5`，所以启动后的第一次搜索
仍按上述初始顺序尝试。

### 3.2 单次结果质量

每个 provider 返回结果后，按四个指标计算 `0..1` 的质量分：

| 指标 | 权重 | 计算方式 |
| --- | --- | --- |
| 有效结果覆盖率 | 0.40 | `有效结果数 / min(count, 10)`，上限 1 |
| 域名多样性 | 0.25 | `唯一域名数 / min(4, 有效结果数)`，上限 1 |
| 摘要长度 | 0.20 | 每个有效结果 `min(1, 文本长度 / 160)` 的平均值 |
| 查询词覆盖 | 0.15 | 查询词在标题、摘要、snippet 中出现的比例 |

有效结果必须同时具备：

- 非空标题；
- 合法的 `http(s)` URL；
- 非空 `summary` 或 `snippet`。

中文等无空格查询会拆成双字组合（bigram）参与覆盖计算。没有有效结果时质量
为 `0`。这个分数是启发式排序依据，不是语义相关性判断。

### 3.3 运行中更新

每次搜索都会更新 provider 的进程内评分：

- 首次成功：评分直接取本次质量分；
- 后续成功：按样本数做滑动平均；
- 调用失败：`score = max(0, score - 0.15)`，样本数不变；
- 显式指定 provider 的调用也会更新评分，但不会触发自动切换。

评分只保存在当前进程内，重启后恢复到默认值 `0.5`。

### 3.4 自动选择流程

```text
按评分排序 provider
  → 调用当前 provider
  → 成功：记录质量
      → 质量 >= 0.75：立即返回
      → 质量 < 0.75：继续尝试下一个 provider，保留当前最佳结果
  → 失败：降低评分，继续尝试下一个 provider
  → 全部尝试完：返回质量最高的成功结果
  → 没有成功结果：抛出最后一次错误
```

关键常量：

```text
DEFAULT_QUALITY   = 0.5
QUALITY_THRESHOLD = 0.75
FAILURE_PENALTY   = 0.15
COVERAGE_TARGET   = 10
SUMMARY_TARGET    = 160
```

自动模式在质量不足或 provider 调用失败时会继续尝试下一个 provider，不再
只对“可重试错误”做 fallback；一旦某个结果达到阈值就提前返回。这样即使某个
provider 返回 4xx 或空结果，其他 provider 仍有机会提供结果。

### 3.5 显式 provider

工具参数 `provider` 可以是 `auto` 或已注册的 provider id：

- `auto`：走质量排序和自动切换；
- 具体 id：只调用该 provider，跳过排序，错误直接抛给工具层；
- 未注册的 id：返回不可重试的 `SearchError`。

工具 schema 的 provider 枚举在注册时由 `ctx.webSearch.list()` 生成。Serper
缺少密钥时不会出现在枚举里。

## 4. Web Fetch 扩展

`web_fetch` / `web_fetch_many` 仍然通过 `ctx.webFetch` 选择 provider。本轮
新增两个可显式选择的 provider，但没有改变 fetch 的自动 fallback 规则。

### 4.1 Provider 列表

| provider | 用途 | 自动模式 | 密钥 |
| --- | --- | --- | --- |
| `deepseek` | DeepSeek Fetch | 主 provider | `DEEPSEEK_API_KEY` |
| `http` | 直接 HTTP、HTML 转文本、分页链接 | 可重试错误时 fallback | 无 |
| `tavily` | Tavily Extract | 仅显式选择 | `TAVILY_API_KEY` |
| `serper` | Serper Scrape | 仅显式选择 | `SERPER_API_KEY` |

自动模式仍由下面的配置决定：

```yaml
- id: web-fetch-service
  name: web-fetch-service
  config:
    provider: deepseek
    fallback: http
```

只有 `FetchError.retryable === true` 时才会从 DeepSeek 切到 HTTP。
不可重试错误不会触发 fallback。显式指定 provider 时也不会触发 fallback。

### 4.2 Tavily Extract

```text
POST {TAVILY_BASE_URL}/extract
Authorization: Bearer <TAVILY_API_KEY>
```

请求字段：

```json
{
  "urls": "https://example.com/article",
  "extract_depth": "basic",
  "include_images": false
}
```

响应映射：

- `results[0].raw_content` → `content`；
- `results[0].url` → `url`，缺失时使用请求 URL；
- 正文第一个一级标题（`# `）→ `title`，没有则为空；
- HTTP 200 但正文为空或只返回 `failed_results` 时，抛可重试 `FetchError`；
- 不解析 HTML 分页。

### 4.3 Serper Scrape

```text
POST {SERPER_SCRAPE_BASE_URL}
X-API-KEY: <SERPER_API_KEY>
```

请求字段：

```json
{ "url": "https://example.com/article", "includeMarkdown": true }
```

`markdown` 是可选字段，必须显式请求；否则 Serper 通常只返回 `text`。

响应映射：

- `markdown` 优先，其次 `text` → `content`；
- `metadata.title` / 顶层 `title` / 正文第一个一级标题 → `title`；
- `metadata.url` → `url`，缺失时使用请求 URL；
- 正文为空时抛可重试 `FetchError`；
- 不解析 HTML 分页。

### 4.4 Serper 可选启用

Serper 是第三个 provider，不要求所有环境都配置密钥：

- 缺少 `SERPER_API_KEY` 时，`web-search-serper` 和 `web-fetch-serper` 向
  stderr 打印提示，并跳过注册；
- 标准 preset 仍可启动，DeepSeek 和 Tavily 正常工作；
- 配置密钥后需要重启 TUI，provider 才会出现在工具参数枚举中。

DeepSeek 和 Tavily 仍是标准 preset 的必需 provider；缺少它们的密钥会在
启动时报错。

### 4.5 标题提取修正

真实 Tavily Extract 返回的 Wikipedia Markdown 会在页面正文前包含
`## Contents` 导航。旧规则取“第一个 Markdown 标题”，会把 `Contents` 当成
页面标题。现在只接受第一个一级标题（`# `），避免把二级导航标题当成标题。

## 5. 配置

### 5.1 Preset

[src/core/preset/standard.yml](../src/core/preset/standard.yml) 新增：

```yaml
- id: web-search-serper
  name: web-search-serper
  config:
    apiKeyEnv: SERPER_API_KEY
    baseURLEnv: SERPER_BASE_URL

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
```

对应 resolver key 在 [src/app/preset-resolver.ts](../src/app/preset-resolver.ts)
中映射到插件模块。

### 5.2 环境变量

```env
TAVILY_API_KEY=
TAVILY_BASE_URL=https://api.tavily.com

SERPER_API_KEY=
SERPER_BASE_URL=https://google.serper.dev
SERPER_SCRAPE_BASE_URL=https://scrape.serper.dev
```

Tavily Search 和 Tavily Extract 共用 `TAVILY_API_KEY` / `TAVILY_BASE_URL`；
Serper Search 和 Serper Scrape 共用 `SERPER_API_KEY`，但 base URL 分开配置。

## 6. 关键文件

```text
src/plugins/websearch/
├── service.ts              # 质量评分、排序、自动选择和显式 provider
├── tool.ts                 # web_search 工具与 provider 枚举
├── types.ts                # SearchBackend / SearchResult / SearchError
└── backends/
    ├── deepseek.ts
    ├── tavily.ts
    └── serper.ts

src/plugins/web-fetch/
├── service.ts              # provider 注册、auto 主/备选择
├── tool.ts                 # web_fetch / web_fetch_many
├── types.ts                # FetchBackend / FetchResult / FetchError / URL 校验
├── fallback.ts             # 只对可重试错误生效的 fallback
├── http.ts                 # 直接 HTTP provider
└── backends/
    ├── deepseek.ts
    ├── tavily.ts
    └── serper.ts
```

## 7. 错误处理

搜索错误：

- 网络错误、超时、`408`、`429`、`5xx` 标记为可重试；
- 其他 4xx 标记为不可重试；
- 自动模式不依赖 `retryable`，任何 provider 失败都会记录降权并继续；
- 所有 provider 都失败时才抛出最后一次错误。

抓取错误：

- 自动 fallback 仍只对 `retryable` 生效；
- 显式 provider 失败直接返回；
- HTTP 后端继续负责 HTML 标题、正文提取、分页链接和反爬挑战页识别。

## 8. 验证

已执行：

```sh
pnpm typecheck
pnpm test
pnpm build
```

结果：类型检查、构建通过，31 个测试全部通过。测试覆盖：

- Serper Search / Scrape 的请求字段和响应映射；
- Tavily Extract 的请求字段、正文映射和失败 fallback；
- 按历史质量切换 provider；
- 显式 provider 跳过排序；
- DeepSeek 可重试错误切到 HTTP；
- 不可重试错误不 fallback；
- 分页链接、批量过滤、URL 校验和标题提取。

真实冒烟：

- Tavily Extract 抓取 Wikipedia，标题正确返回 `Artificial intelligence`；
- 真实 `web_search` 使用标准 provider 配置正常返回结果；
- Serper Search 返回 3 条 `organic[]` 结果；
- Serper Scrape 抓取 `example.com`，返回 Markdown 正文和标题 `Example Domain`；
- 标准 preset 挂载后 provider 列表和工具列表符合预期，包含 `serper`。

## 9. 已知限制

1. 真实 Serper 调用只做手动 smoke test，默认测试仍使用本地 mock，避免网络和
   计费影响；
2. Serper Scrape 的 `metadata` 字段可能随站点变化；当前已确认真实 Markdown
   正文和标题，复杂站点的字段仍需抽查；
3. 质量评分是启发式指标，不判断语义正确性，也不保证不同查询之间的分数可比；
4. 评分只存在当前进程内，重启后重置，不跨会话持久化；
5. Fetch 没有按质量自动选择 provider，Tavily 和 Serper 仍由模型显式指定；
6. 首轮搜索仍可能有多个 provider 质量相同，此时按配置顺序和注册顺序决定。

## 10. 相关文档

- [Web Search 设计](websearch.md)
- [Web Fetch 设计](web-fetch.md)
- [Tavily 后端](tavily.md)
- [Serper 后端](serper.md)
- [Preset 与插件管理](preset.md)
- [模块依赖图](module-dependencies.md)
