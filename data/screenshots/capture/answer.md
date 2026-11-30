已按要求先搜索再抓取。主文档页由 JS 渲染、正文未能读出，因此改抓同一页面的 Markdown 原文（.md）。

**Tavily Extract API 要点**
1. 接口：`POST https://api.tavily.com/extract`，用 Bearer `tvly-YOUR_API_KEY` 认证，返回网页原始内容。
2. 必填 `urls`：单个字符串或 1–20 个 URL 的数组，一次批量抓取；请求选项对整批生效。
3. `query` 用于按意图对内容块排序，配合 `chunks_per_source`（1–5，默认 3，每块约 800 字符）控制 `raw_content` 长度，仅在传 `query` 时可用。
4. `extract_depth`：`basic`（默认，5 次成功抓取 1 credit）/ `advanced`（含表格与内嵌内容，5 次 2 credits，延迟更高）。
5. 可选参数：`include_images`、`include_favicon`、`include_published_date`（beta，估测发布日）、`format`（markdown 默认 / text）、`timeout`（1.0–60s）、`include_usage`。
6. 响应需同时检查 `results` 与 `failed_results`：HTTP 200 也可能有失败项或空结果，返回顺序不保证。

**URL**：https://docs.tavily.com/documentation/api-reference/endpoint/extract （原文：https://docs.tavily.com/documentation/api-reference/endpoint/extract.md）