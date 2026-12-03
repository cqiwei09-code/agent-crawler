**Tavily Extract API 要点**

1. 端点：`POST https://api.tavily.com/extract`，鉴权用 `Bearer tvly-...` API Key；作用是"从指定 URL 提取原始网页内容"。
2. `urls`：单个 URL 或 1–20 个 URL 的数组，一次批量抓取，选项对整批生效。
3. 返回分 `results` 与 `failed_results` 两个数组——即使 HTTP 200 也需同时检查，部分 URL 可能单独失败。
4. `query` 用于按用户意图对内容块重排；`chunks_per_source`（1–5，默认 3）仅在给了 query 时可用，每块约 800 字符，拼接在 `raw_content` 中。
5. `extract_depth`：`basic`（默认，含表格/嵌入内容少）每 5 个成功 URL 计 1 credit，`advanced` 计 2 credits 但成功率与数据量更高。
6. 其他参数：`include_images`、`include_favicon`、`include_published_date`（beta）、`format`（markdown 默认 / text）、`timeout`（1–60 秒，basic 默认 10s、advanced 30s）。
7. 备注：首次抓取的渲染页返回的是站点配置 JSON，改用 `.md` 版本取到正文；官方另有《Best Practices for Extract》讲参数调优。

来源：Tavily Extract – Tavily Docs https://docs.tavily.com/documentation/api-reference/endpoint/extract （正文版 https://docs.tavily.com/documentation/api-reference/endpoint/extract.md ）