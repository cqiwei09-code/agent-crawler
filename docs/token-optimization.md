# Token 用量、执行耗时与准确率优化

在不改变 `Session` 事件溯源不可变日志、遵循 `AGENTS.md` Ponytail 精简原则的前提下，项目从**上下文投影压缩**、**工具输出源头瘦身**、**多模态降采样**、**搜索/抓取降延迟与反爬止损**以及**并行子代理上下文提纯**五个维度优化 Token 消耗、端到端耗时与准确率。

## 1. 请求投影与历史压缩（`src/core/agent-loop/index.ts`）

- 在调用 `ctx.llm.complete` 前通过纯函数投影（`projectMessagesForLlm` / `projectMessagesAtCheckpoints`）控制上下文增长，不修改 `Session` 原始事件日志：
  - **滑动折叠（`sliding`）**：保留近期工具轮次完整原文，折叠过长历史工具输出，并在后续轮次卸载已处理过的初始图片块。
  - **KV-cache 友好分层检查点压缩（`checkpoint`）**：在固定检查点冻结前缀以提升提示词缓存命中率，折叠陈旧搜索结果与超长抓取原文，同时保留最新结构化 Markdown 表格。
- `RunOptions` 提供 `onUsage` 回调汇总 `inputTokens` / `outputTokens` / `totalTokens` / `cacheReadTokens` / `reasoningTokens`，并在 TUI 底部状态栏（`src/app/tui.ts`）实时展示。

## 2. 工具源头瘦身、定向切片与去噪

- **`web_search`（`src/plugins/websearch/tool.ts`、`service.ts`）**：支持 `parallel` 并发合并去重（带早返回宽限窗，规范化尾斜杠与跟踪参数）与 `cascade` 级联回退，限制默认摘要长度与条数。
- **`web_fetch` / `web_fetch_many`（`src/plugins/web-fetch/tool.ts`、`http.ts`）**：
  - 60 页 LRU 页面缓存（按 `provider + url` 键），支持 `focus` 关键词定向切片与 `offset` 分页续读，避免重复抓取；
  - 自动清理 base64 占位符、脚注/编辑锚点噪音、长页尾部图片提示；
  - `web_fetch_many` 在同批 >= 3 页时自动剥离 >= 60% 页面共有的跨页导航栏/页脚模板；
  - HTML 解析保留 `article:published_time` / `datePublished` 发布时间，将 `<td>/<th>` 转为 ` | ` 保持表格列对齐，并仅对无 `<table>` 且非分页的长文章启用 Readability 提纯。
- **`read_file` / `read_image`（`src/tools/read-file.ts`、`read-image.ts`）**：支持 UTF-8 文本、PDF、OOXML（`.docx`）及超长单行 JSON 格式化读取；`read_image` 支持基于字节嗅探的无扩展名图片 URL 与附件引用解析。

## 3. 多模态降采样（`src/plugins/attachment/store.ts`）

- `LocalAttachmentStore` 支持配置 `normalization` 像素与字节上限，在保持小字可读的前提下控制视觉 Token 成本。

## 4. 会话去重、反爬熔断与研究监控（`src/core/agent-loop/index.ts`、`src/plugins/web-fetch/fallback.ts`）

- **统一错误壳识别与快失败**：`FallbackFetchBackend` 识别 401/403/402/429 及 HTTP 200 错误壳并自动回退，合法紧凑 JSON 直接早停，遇调用方 `AbortSignal` 立即停止。
- **会话内去重与域名熔断**：完全相同的只读工具调用直接短路；同一域名连续触发反爬/拦截后熔断，引导改用 `site:` 检索公开摘要。
- **卡壳监控与定时收束**：连续多轮无新证据时注入 `[监控打断]` 提示换角度思考；支持 `maxRounds` 与 `deadlineMs` 配合 `synthesizeOnLimit` 收束作答。

## 5. 受控并行研究子代理（`src/plugins/subagent/tool.ts`）

- `research_subtasks` 可为多个独立目标派生隔离 `Session` 子代理并发查证（限时、限轮、连续无进展自动掐断、禁止递归）。
- 原始网页随子会话销毁，仅向主上下文注入高密度提纯证据与来源 URL，并通过 `AsyncLocalStorage` 将子代理 Token 与工具活动完整汇总到主流程。
