# websearch

## 职责

提供搜索能力 seam 和面向模型的 `web_search` 工具：

```text
ctx.webSearch   搜索 provider 注册、质量排序、跨会话统计、cascade/parallel 策略
web_search      参数校验、搜索调用、结果格式化
```

具体 provider：

```text
POST {DEEPSEEK_BASE_URL}/v1/tools/search
POST {TAVILY_BASE_URL}/search
POST {SERPER_BASE_URL}/search
```

## 文件

- `service.ts`：`WebSearchService` / `ctx.webSearch`，provider 注册、质量评分、
  自动排序和统计更新。
- `tool.ts`：注册 `web_search`，不 import 具体 provider。
- `types.ts`：`SearchBackend`、`SearchRequest`、`SearchResult`、`SearchError`。
- `backends/deepseek.ts`：DeepSeek Search provider 插件。
- `backends/tavily.ts`：Tavily Search provider 插件。
- `backends/serper.ts`：Serper Search provider 插件。

## 组合方式

插件由 [src/core/preset/standard.yml](../../../src/core/preset/standard.yml) 声明，而不是在
`main.ts` 里硬编码：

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

- id: tool-web-search
  name: tool-web-search
```

`provider` / `fallback` 只决定初始首选和次选；之后按每个 provider 的历史结果
质量排序。跨会话经验由 [tool-memory](../../../docs/tool-memory.md) 插件承担；
DeepSeek、Tavily 缺失密钥会启动失败，Serper 缺失时只警告并跳过。
`SEARCH_PROVIDER` 和 `SEARCH_FALLBACK` 环境变量不参与运行。

## 工具参数

- `query`：1–128 字符；
- `count`：1–50，默认 10；Tavily 单次最多返回 20 条；
- `provider`：可选，`auto`（默认）或已注册的 provider id；显式选择会跳过质量
  排序。`auto` 会在结果质量不足或 provider 调用失败时继续尝试下一个。

搜索只返回摘要，正文由 `web_fetch` 获取；每条摘要最多 500 字符。
