# websearch

## 职责

提供搜索能力 seam 和面向模型的 `web_search` 工具：

```text
ctx.webSearch   搜索 provider 注册、选择和 fallback
web_search      参数校验、搜索调用、结果格式化
```

具体 provider：

```text
POST {DEEPSEEK_BASE_URL}/v1/tools/search
POST {TAVILY_BASE_URL}/search
```

## 文件

- `service.ts`：`WebSearchService` / `ctx.webSearch`，provider 注册和 fallback。
- `tool.ts`：注册 `web_search`，不 import 具体 provider。
- `types.ts`：`SearchBackend`、`SearchRequest`、`SearchResult`、`SearchError`。
- `fallback.ts`：按可重试错误切换 provider。
- `backends/deepseek.ts`：DeepSeek Search provider 插件。
- `backends/tavily.ts`：Tavily Search provider 插件。

## 组合方式

插件由 [src/core/preset/standard.yml](../../../src/core/preset/standard.yml) 声明，而不是在
`main.ts` 里硬编码：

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

- id: tool-web-search
  name: tool-web-search
```

provider 配置优先读取 `apiKey` / `baseURL`；未提供时读取对应的环境变量。
`SEARCH_PROVIDER` 和 `SEARCH_FALLBACK` 环境变量不再参与运行，provider 选择
由 preset 中的 `web-search-service` 配置决定。

## 工具参数

- `query`：1–128 字符；
- `count`：1–50，默认 10；Tavily 单次最多返回 20 条；
- `provider`：可选，`auto`（默认）或已注册的 provider id；显式选择会跳过
  primary/fallback，结果不足或无关时可切换引擎重试。

搜索只返回摘要，正文由 `web_fetch` 获取；每条摘要最多 500 字符。
