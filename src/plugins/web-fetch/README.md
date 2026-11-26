# web-fetch

## 职责

提供抓取能力 seam 和面向模型的 `web_fetch` 工具：

```text
ctx.webFetch   抓取 provider 注册、选择和 fallback
web_fetch      参数校验、抓取调用、正文裁剪和格式化
```

具体 provider：

```text
POST {DEEPSEEK_BASE_URL}/v1/tools/fetch
GET  {目标 URL}（直接 HTTP）
```

## 文件

- `service.ts`：`WebFetchService` / `ctx.webFetch`，provider 注册和 fallback。
- `tool.ts`：注册 `web_fetch`，不 import 具体 provider。
- `types.ts`：`FetchBackend`、`FetchRequest`、`FetchResult`、`FetchError`。
- `fallback.ts`：按可重试错误切换 provider。
- `backends/deepseek.ts`：DeepSeek Fetch provider 插件。
- `backends/http.ts`：直接 HTTP 抓取 provider 插件。

## 组合方式

插件由 [src/core/preset/standard.yml](../../../src/core/preset/standard.yml) 声明：

```yaml
- id: web-fetch-service
  name: web-fetch-service
  config:
    provider: deepseek
    fallback: http

- id: web-fetch-deepseek
  name: web-fetch-deepseek
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    baseURLEnv: DEEPSEEK_BASE_URL

- id: web-fetch-http
  name: web-fetch-http

- id: tool-web-fetch
  name: tool-web-fetch
```

provider 配置优先读取 `apiKey` / `baseURL`；未提供时读取对应的环境变量。
`web-fetch-http` 不需要密钥。设计说明见
[docs/web-fetch.md](../../../docs/web-fetch.md)。

## 工具参数

- `url`：绝对 http(s) URL，不能带用户名或密码；
- `max_chars`：正文上限，500–20000，默认 6000。
