# src/tools

## 职责

放不依赖多后端的简单工具插件。每个文件是一个 Cordis 插件，负责一个工具或
IO 细节。

## 对外接口

每个插件导出 `name`、`inject`、`Config` 和 `apply(ctx, config)`，并通过
`ctx.tools.register()` 注册：

- `read-file.ts` → `read_file`（工作区内 UTF-8 文本文件，`inject = ['tools']`）
- `read-image.ts` → `read_image`（工作区内图片或 `http(s)` 图片 URL，`inject = ['tools', 'attachments']`，通过 `detectImage` 做字节级格式识别，不依赖 URL 扩展名）

`web_search` 位于 `src/plugins/websearch`，`web_fetch` / `web_fetch_many` 位于
`src/plugins/web-fetch`，`browse_interact` 位于 `src/plugins/firecrawl-browse`。

## 依赖的本项目模块

- 不 import `core` 的具体文件；通过 Cordis 的 `ctx.tools`（及 `ctx.attachments`）服务协作。
- 外部依赖：Node `fs/promises`、`path` 及 `src/plugins/attachment` 导出的字节检测接口。

## 对照 DeepSeek Harness

- 没有直接复制某个上游工具文件。
- 参考上游“工具是插件、服务商细节留在工具内、core 不 import 具体工具”
  的设计；具体实现由本项目自写。

## 本项目的适配

- `read_file` 只读工作区内 UTF-8 文本，单文件上限 5 MiB，支持行范围。
- `read_image` 单图下载/读取上限 20 MiB，返回文本说明块 + `ImageBlock` 引用。
