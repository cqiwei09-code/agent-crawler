# Token 用量、执行耗时与准确率优化方案

在不改变 `Session` 事件溯源不可变日志、遵循 `AGENTS.md` Ponytail 精简原则的前提下，从**上下文投影折叠**、**工具输出源头瘦身**、**多模态图片降采样与跨轮去重**、**抓取链降延迟**、**轮数与反爬止损**以及**持久化单题诊断日志**六个方面同时优化 Token 消耗、端到端耗时与准确率。

## 1. 瓶颈定位

1. **平方级上下文膨胀（Token 最大头，占比约 70%+）**：`AgentLoop` 每轮都重发全部历史 `web_fetch`（默认 6,000 字）与 `web_search`（10 条 × 500 字）原文；当单题走到 15+ 轮时，输入 Token 呈 $O(N^2)$ 增长。
2. **多模态图片跨轮重复计费**：首条消息携带的索引图（默认上限 `2048×2048`）在后续每一轮工具循环中都会重复以 base64 发送。
3. **串行 5 级抓取链放大耗时**：`bench.yml` 原配置 `tavily -> firecrawl -> deepseek -> http -> serper`，当页面偏短（`< 800` 字）或遇到反爬页时，`FallbackFetchBackend` 会顺序跑完 5 个后端，单次 `web_fetch` 最坏耗时 25～60 秒；`web_search` 的 `parallel` 模式每轮也要等待最慢的搜索源。
4. **长尾死磕与黑盒排查**：`BENCH_MAX_ROUNDS = 40`、`SOFT_DEADLINE_MS = 140s` 允许模型在反爬站点上反复试探 20+ 轮；同时 Runner 在每题结束后会删除临时目录里的 `timing.json` / `trace.jsonl`，导致无法事后复盘具体哪一题慢、哪一题错。

## 2. 实施方案

### 2.1 请求投影层：历史折叠 + 图片跨轮去重 + Token 统计
- **文件**：`src/core/agent-loop/index.ts`
- 在 `runTurn` 调用 `ctx.llm.complete` 前增加纯函数投影 `projectMessagesForLlm`（通过 `RunOptions.compactHistory` 控制，Bench 模式开启，不影响 `Session` 原始日志和日常 TUI）：
  - **保留近 2 个工具轮次的完整输出**，更早轮次超过 `600` 字符的 `tool` 文本自动折叠为 `前 400 字 + 省略提示 + 后 150 字`。
  - **首条用户消息中的图片仅在第 1～2 轮随请求发送**，从第 3 轮起在请求投影中移除 `ImageBlock`（保留文本提示），由模型首轮提取的关键文字线索支撑后续检索。
- `RunOptions` 新增 `onUsage?: (usage: TokenUsage) => void`，每轮回调精确统计 `inputTokens` / `outputTokens` / `totalTokens` / `reasoningTokens`。

### 2.2 工具源头瘦身与 `focus` 关键词定向切片
- **文件**：`src/plugins/websearch/tool.ts`、`src/plugins/web-fetch/tool.ts`
- **`web_search`**：默认 `count` 从 `10` 降为 `6`，单条 `SUMMARY_LIMIT` 从 `500` 降为 `260` 字。
- **`web_fetch`**：
  - `SINGLE_DEFAULT_MAX_CHARS` 从 `6000` 降为 `3500`，`BATCH_DEFAULT_MAX_CHARS` 从 `4000` 降为 `2000`；
  - 清理正文中的 `data:image/...` 内联噪音与冗余空行；
  - 新增可选参数 `focus`（关键词/短语）：命中时保留页头元信息与前 500 字导语，并仅提取每个命中行前后窗口（前 2 行 + 命中行 + 后 3 行），避免整页导航栏与页脚污染上下文。

### 2.3 降低网络耗时：级联搜索 + 精简 3 级快速抓取链
- **文件**：`src/app/presets/bench.yml`
- **`web-search-service`**：改为 `strategy: cascade`（`tavily` 主源、`serper` 备用、`deepseek` 兜底），首选质量达标即刻返回，无需等待最慢源。
  > 现状更新（2026-12-17）：bench preset 现改为 `strategy: parallel`（tavily + serper + deepseek 并发合并去重），用更高召回减少总轮次与 Token；`standard.yml` 原本也是 `parallel`。
- **`web-fetch-service`**：改为 3 级快速链 `deepseek`（实测约 130ms）→ `tavily`（JS/富文本页高成功率）→ `http`（直连与分页兜底），避免遇到短页或反爬页时串行卡在 5 个后端上。
  > 现状更新（2026-12-17）：bench preset 已进一步收敛为单后端 `firecrawl`（`fallbacks: []`、`timeoutMs: 30000`），只在缺少 `FIRECRAWL_API_KEY` 时降级为单后端 `http`，以规避多级 fallback 在 abort 后切换后端触发的 runner 代理竞态；`standard.yml` 仍保留多后端链。

### 2.4 多模态图片像素预算收紧
- **文件**：`src/plugins/attachment/store.ts`、`src/app/presets/bench.yml`
- `LocalAttachmentStore` 的 `Config` 透传可选 `normalization?: Partial<NormalizationPolicy>`。
- `bench.yml` 为 `attachment-local` 配置 `normalization: { maxPixels: 1280000, maxDimension: 1440, maxBytes: 1048576 }`，确保索引图小字清晰的同时削减约 50% 视觉 Token。

### 2.5 轮数/超时收紧、反爬止损与持久化诊断日志
- **文件**：`src/app/bench.ts`、`src/core/system-prompt/index.ts`
- `BENCH_MAX_ROUNDS` 从 `40` 下调为 `11`，`SOFT_DEADLINE_MS` 从 `140_000` 上调为 `115_000`（配合 `synthesizeOnLimit: true` 提前收束作答）；`runBench` 传入 `toolConcurrency: 2` 限制同轮工具并发，`tool-subagent` 在 bench 下 `concurrency: 1`。
- 更新 `SYSTEM_PROMPT`：
  - 首轮看图时先把识别出的全部文字、编号、日期简短写出再检索；
  - 遇到 403/登录墙反爬站点禁止反复换 URL 强抓，改用 `web_search`（如 `site:<domain> "<关键词>"`）查索引摘要；
  - 抓取长页优先传 `focus` 参数；工具调用轮次不输出冗长铺垫，核实后立即作答。
- 在 `bench.ts` 中将每题脱敏摘要（不含 `?ticket=` 签名链接）追加写入仓库 `.agent-crawler/bench-history.jsonl`（包含 `elapsedMs`、`rounds`、`toolCalls`、`tools`、`inputTokens`、`outputTokens`、`totalTokens`、`images`、`prompt`、`answer`），便于精确复盘每题耗时、Token 与错题原因（如定位第 7 题）。

## 3. 验证方式

1. 补充单元测试（历史折叠、第 3 轮图片卸载、`web_fetch` `focus` 切片、`LocalAttachmentStore` 自定义 `normalization`、Token 统计），保证 `pnpm typecheck` 与 `pnpm test` 全部通过。
2. 重新执行 `harness-bench run --data-id websearch-bench@v1 --rerun -- crawler`，查看 `.agent-crawler/bench-history.jsonl` 逐题核对耗时、Token 消耗及第 7 题表现，并针对第 7 题具体失分点做定向修复。

## 4. 产品级持续演进（已落地）

- **证据边界与前提核查**（`src/core/system-prompt/index.ts`）：严禁将来源未写明的细节脑补外推；对多源共创或前提不成立的问题先拆解各方出处并标注“公开资料未披露”。
- **HTML 发布时间元数据保留**（`src/plugins/web-fetch/http.ts`）：自动提取 `article:published_time` / `datePublished`，补齐时间线核验依据。
- **搜索源按配置顺序级联**（`src/plugins/websearch/service.ts`）：严格遵循配置优先级（`tavily -> serper -> deepseek`）级联回退，避免中文查询强行切到单源导致召回下降。
- **Readability 表格与短页保护**（`src/plugins/web-fetch/http.ts`）：仅对非分页、无 `<table>` 且正文长度 >= 4,000 字符的长文章启用 Readability 提纯，保留财报表格与维基信息框。
- **快失败与短 JSON 早停**（`src/plugins/web-fetch/fallback.ts`、`backends/{deepseek,tavily}.ts`、`http.ts`）：收紧单后端超时（12～15s），合法紧凑 JSON 响应直接早停不再冗余回退。
- **会话内去重与反爬域名熔断**（`src/core/agent-loop/index.ts`）：完全相同的只读工具调用 0ms 短路；同一域名连续 2 次触发 401/403/反爬校验后熔断并提示改用 `site:` 搜索。
- **TUI 实时 Token 与缓存看板**（`src/app/tui.ts`）：底部状态栏接入 `onUsage` 实时展示 `tokens`、`cache` 命中率与 `rounds`。
- **批量抓取跨页模板去噪与表格列保留**（`src/plugins/web-fetch/tool.ts`、`http.ts`）：`web_fetch_many` 在同批 >=3 页时自动剥离 >=60% 页面共有的导航栏/页脚行；HTML `<td>/<th>` 转换为 ` | ` 保持多列表格对齐。
- **通用研究监控与独立复核建议**（`src/core/agent-loop/index.ts`）：用内容级信号（相似查询、搜索摘要新增词元占比、同域名抓取次数、抓取受阻）判断是否卡壳，连续 2 轮无新证据时注入 `[监控打断]` 并调用独立无工具监控代理给出下一步建议；主代理每 4 轮还会收到一次 `[监控巡检]` 独立复核建议，避免只换 URL 不换思路的空转。监控摘要会带上轮数上限与已抓取 URL 列表，并提醒回溯最早一手出处、禁止建议重抓已抓取 URL。
- **页面缓存与工具并发阀**（`src/plugins/web-fetch/tool.ts`、`src/core/agent-loop/index.ts`、`src/app/bench.ts`）：`web_fetch` / `web_fetch_many` 共用按 `provider+url` 键的 60 页 LRU 缓存，不同 `focus` 复用同一抓取结果；`web_fetch_many` 批内并发从 3 降为 2；`AgentLoop` 新增 `toolConcurrency` 上限，bench 下设为 2。
- **受控并行研究子代理与上下文提纯**（`src/plugins/subagent/tool.ts`）：需要并行查证独立目标或独立复核结论时调用 `research_subtasks` 派生隔离 `Session` 子代理（上限 3 轮、限时止损、连续 2 轮无进展 `abortOnStall` 自动掐断、禁递归），原始网页随子会话销毁，仅向主上下文注入高密度提纯证据与 URL，并通过 `AsyncLocalStorage` 完整汇总全链路 Token 与来源记录。
