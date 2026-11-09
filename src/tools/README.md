# src/tools

## 职责

放具体工具插件。每个文件是一个 Cordis 插件，负责一个工具的服务商或 IO 细节。

## 对外接口

每个文件导出 `name`、`inject = ['tools']`、`Config` 和 `apply(ctx, config)`，
并通过 `ctx.tools.register()` 注册：

- `web-search.ts` → `web_search`（Tavily 搜索）
- `web-fetch.ts` → `web_fetch`（HTTP 抓取 + HTML 转文本）
- `read-file.ts` → `read_file`（工作区内 UTF-8 文件）

## 依赖的本项目模块

- 不 import `core` 的具体文件；通过 Cordis 的 `ctx.tools` 服务注册工具。
- 外部依赖：Tavily API、全局 `fetch`、Node `fs/promises` 和 `path`。

## 对照 DeepSeek Harness

- 没有直接复制某个上游工具文件。
- 参考上游“工具是插件、服务商细节留在工具内、core 不 import 具体工具”
  的设计；具体实现由本项目自写。

## 本项目的适配

- `web_search` 需要 `TAVILY_API_KEY`，只返回标题、URL 和摘要。
- `web_fetch` 只抓一个静态 HTTP(S) 页面，默认 2 MiB、20 秒超时，会把
  反爬挑战页识别为错误。
- `read_file` 只读工作区内 UTF-8 文本，单文件上限 5 MiB，支持行范围。
