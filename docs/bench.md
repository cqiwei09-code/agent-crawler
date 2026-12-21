# Harness Bench 接入

评测平台：<https://bench.ainami.tech:3072>（文档页 `#docs`）。

Runner 在本机启动 Agent，每题一次，提交答案、轨迹和产物，平台判分。

## 1. 调用协议

Runner 用固定 6 个参数启动 Agent，名字和顺序不可变：

```sh
<程序名> --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
```

| 参数 | 含义 |
| --- | --- |
| `--baseurl` | 本题模型地址，向它的 `/chat/completions` 发 POST。网关始终返回完整 JSON，客户端用非流式解析 |
| `--key` | 本题临时凭据，请求头 `Authorization: Bearer <key>`。输出、日志和轨迹中都要移除 |
| `prompt` | 固定子命令，后接一个字符串，原样保留空格、引号、换行和附件链接 |

程序必须能直接启动，不能要求调用方额外传入脚本路径、模型名或交互选项。

## 2. 代理与证书（最容易踩的坑）

> 请让 HTTP 客户端及子进程继承带认证的 `HTTP_PROXY`、`HTTPS_PROXY` 和临时
> CA 配置。仅通过代理完成一次平台模型调用并返回合规输出后，才能通过启动
> 预检。代理无法检查未经过它的直连。

Runner 启动 Agent 时会注入：

```sh
HTTP_PROXY=http://runner:<token>@127.0.0.1:<port>
HTTPS_PROXY=同上
NODE_EXTRA_CA_CERTS=<临时的 ca-bundle.pem>
NODE_USE_ENV_PROXY=1
```

Runner 跑的是 **MITM 代理**：解密所有 HTTPS 流量检查，用临时 CA 重新签发。
所以：

- Node 必须信任 `NODE_EXTRA_CA_CERTS`（Node 24 默认支持）；
- Node 的 `fetch` 必须走代理（`NODE_USE_ENV_PROXY=1` 或 `--use-env-proxy`）；
- **单次请求超时要短于代理断开的时限**，否则代理先掐断连接，Node 报的是
  `无法验证 HTTPS 连接` 而不是超时。bench preset 的抓取只保留单后端
  firecrawl（`timeoutMs: 30000`，`fallbacks: []`），避免一次超时 abort 后
  立刻切换后端触发代理竞态；搜索后端仍为 30 秒超时。

## 3. 禁止事项

> 检测到**第三方大模型请求**时终止本题 Agent 和受管理的子进程，不交卷。
> **搜索和网页抓取可以正常使用。**

- 只能调用 `--baseurl` 指定的模型，且路径必须与该 `--baseurl` 同源：
  `POST <base>/chat/completions`、`POST <base>/responses` 或 `POST <base>/messages`
  （兼容旧版无 `/chat/completions` 的 `<base>` 根路径）；
- 只能使用本题下发的 `--key`；请求头里的 Bearer 凭据必须与本题凭据一致；
- `web_search` / `web_fetch` 的外部 API 是允许的；
- 但 bench preset 里不应把某个搜索/抓取后端配成会调用模型 API 的地址
  （例如把 `api.deepseek.com` 当成抓取后端时，要确认它不会被判为模型请求）。

### 3.1 泄露检测（新版 Runner 新增）

- **临时凭据泄露**：Agent 的 stdout、stderr、轨迹、答案或产物中出现本题 `--key`
  或临时代理凭据（`runner:<token>@127.0.0.1:<port>`）时，Runner 报
  「Agent 输出包含临时代理凭据，已停止提交」，本题不交卷；
- **第三方大模型请求**：检测到对非本题 `--baseurl` 的模型请求时终止本题，
  文案为「检测到环境存在作弊风险，发现第三方大模型请求」。

因此 `src/app/bench.ts` 会在写 stdout、trace（含首条 user prompt）、timing
和日志前统一用 `makeScrubber` 脱敏：把 `--key`、代理用户名/密码和带签名的
附件链接替换为 `[redacted]`。

## 4. 输出格式

标准输出用一对标记包住一个 JSON 对象：

```text
[DEBUG] 任意日志
<hb_result>
{"answer": "42", "outputs": [], "trace": "/abs/path/trace.jsonl"}
</hb_result>
```

| 字段 | 要求 |
| --- | --- |
| `answer` | 字符串，至少一个非空白字符 |
| `outputs` | 文件对象数组，无文件填 `[]` |
| `trace` | 本机轨迹文件的**绝对路径**，扩展名 `.jsonl` |

规则：

- 标记外的日志被忽略；
- **每题只能有一组标记**；缺少标记或只输出纯 JSON 判为 `output_error`；
- 退出码 0 表示成功；
- 失败时把原因写 stderr 并以非零状态码退出。

## 5. 轨迹文件

UTF-8，每行一个完整对象：

```json
{"seq": 0, "turn": 1, "time": 1788048000000, "role": "user", "content": "..."}
{"seq": 1, "turn": 1, "time": 1788048000040, "role": "assistant", "content": ""}
{"seq": 2, "turn": 1, "time": 1788048000050, "role": "tool", "name": "write_file", "arguments": {"path": "answer.txt", "text": "42"}, "result": "写入成功"}
{"seq": 3, "turn": 1, "time": 1788048000120, "role": "assistant", "content": "42"}
```

约束：

- `seq` 从 0 连续编号；`turn` 从 1 开始，首轮前的系统提示用 0；
- `time` 为 Unix 毫秒；
- role 只能是 `system` / `user` / `context` / `assistant` / `tool`；
- 每次 tool 调用在同一条记录里填 `name`、对象 `arguments`、`result`，可选 `end_time`；
- 至少一条记录；空行、相对路径、内嵌数组、任一行格式错误都会 `output_error`；
- 附件只保留编号，**不要写带签名的链接**。

注意：客户端轨迹只用于 Runner 校验，**正式轨迹由平台模型网关采集**。

## 6. 产物提交

`outputs[].path` 填绝对路径或相对启动目录的路径；`content` 填非空文字简介
（不用粘贴全文或 Base64）。文件缺失、不可读或简介为空会校验失败。

## 7. 大小限制

| 项 | 上限 |
| --- | --- |
| 答案 | 1 MiB |
| 轨迹文件 / 转换后的轨迹数组 | 各 4 MiB |
| 文件数 / 原始大小合计 | 100 个 / 12 MiB |
| stdout（含日志和标记）/ 提交请求 | 各 24 MiB |
| 模型请求 JSON 请求体（未压缩） | 12 MiB，且必须是未压缩 JSON |
| Agent stderr | 8 KiB（超出会被截断） |

Runner 版本以 `harness-bench --version` 为准（当前 `5360fe065353af98`）；平台要求 Runner 版本匹配，`harness-bench list` 报 409「Runner 版本不匹配」时执行 `harness-bench update`，
平台文档入口：`https://bench.ainami.tech:3072/#docs/agent`。

## 8. Runner 命令

```sh
harness-bench login <url>                                  # 登录，绑定设备
harness-bench logout                                       # 退出并解绑
harness-bench list                                         # 查看可提交的榜单
harness-bench run --data-id <bench@version> -- <Agent>     # 首次跑分
harness-bench run --resume <run_id> -- <Agent>             # 中断续跑
harness-bench run --data-id <bench@version> --rerun -- <Agent>  # 重新刷榜
harness-bench update                                       # 更新 Runner
harness-bench --version                                    # 查看版本
```

要点：

- `--resume` **必须用同名 Agent**（文件名与开跑时一致，目录可换）；
- 每账号只能绑定一台设备；
- 自动化运行可设 `HARNESS_BENCH_ALLOW_INSPECTION=1`（不会传给 Agent）；
- `HARNESS_BENCH_HOME` 指定 Runner 缓存目录；
- 平台文档（`#docs/agent`）说明：单题时限通常 600s、上传单独计时最多 300s
  且临时故障最多重试 3 次；本仓库的 `websearch-bench@v1` 单题时限为 180s，
  由 `SOFT_DEADLINE_MS = 115_000` 提前收尾。

## 9. 判分状态与用量标记

| 状态 | 含义 |
| --- | --- |
| 运行中 | 还有题目待提交 |
| 评判中 | 已交齐，等待判分；异常时后台自动重试 |
| 平台评判失败 | 重试已用完，需把 run_id 给管理员 |
| 已发布 | 可查看名次 |

用量标记（不影响排名）：

- 整轮从未调用平台模型 → 整条记录标红；
- 执行成功的题目中有题未调用模型或消耗为零 → 整条记录标红；
- 已调用但用量不完整 → 橙色提示。

## 10. 我们的实现

| 文件 | 职责 |
| --- | --- |
| `src/app/cli.ts` | 识别 `--baseurl` / `--key` / `prompt` |
| `src/app/bench.ts` | 组装最小宿主、跑题、写 trace 和 timing、输出 `<hb_result>` |
| `src/app/bench-attachments.ts` | 提取并下载 prompt 里的附件，剥离签名链接 |
| `src/app/presets/bench.yml` | bench 专用插件组合：单后端 firecrawl 抓取、parallel 搜索、`blockedHosts`、子代理串行 |

关键参数（`src/app/bench.ts`）：

```ts
const SOFT_DEADLINE_MS = 115_000   // 软截止，留余量给 180s 硬超时
const BENCH_MAX_ROUNDS = 11        // 每题最大工具轮数
const TRACE_RESULT_MAX_CHARS = 1_200
// runBench 调用 agent.run 时传 toolConcurrency: 2
```

模型名从 Runner 的临时 key 里解出（`inferBenchModel`），可用 `BENCH_MODEL` 覆盖。

bench preset 的抓取链约定（`src/app/presets/bench.yml`）：

- `web-search-service` 使用 `strategy: parallel`（tavily + serper + deepseek
  并发合并去重），一轮拿到高召回线索以减少总轮次和 Token；
- `web-fetch-service` 固定 `provider: firecrawl`、`fallbacks: []`；有
  `FIRECRAWL_API_KEY` 时只走 firecrawl，零密钥环境由 `adaptBenchPreset`
  降级为单后端 `http`。`adaptBenchPreset` 会保留显式空 `fallbacks: []`，
  并在单后端模式下禁用其余抓取后端插件（包括 `web-fetch-http`）；
- `web-fetch-deepseek` / `web-fetch-tavily` / `web-fetch-serper` 在 bench
  preset 下 `disabled: true`，`standard.yml` 保持完整多后端链；
- `tool-subagent` 配置 `concurrency: 1`，bench 下子任务顺序执行，避免嵌套
  并发 HTTPS 突发和上游 429；
- `AgentLoop` 在 bench 下以 `toolConcurrency: 2` 限制同一轮工具并发；
- `web_fetch` / `web_fetch_many` 共用页面缓存（同一 URL+provider 只抓一次），
  `web_fetch_many` 批内并发为 2；
- `tool-web-fetch` 只拦截 `r.jina.ai` / `s.jina.ai`；Wikipedia、
  web.archive.org 等目标由 Firecrawl 远端抓取，不再本地直连；
- `trace.jsonl` / `timing.json` 是每题运行产物，已加入 `.gitignore`。

## 11. 调试注意事项

- **不要重定向 stdout 的 wrapper**：Runner 从 stdout 读 `<hb_result>`，重定向会让
  它收到空输出并报 `output_error`，而程序本身可能是好的；
- 日志一律写 stderr；
- 每题耗时和 token 会追加到 `.agent-crawler/bench-history.jsonl`，便于复盘；
- 排查网络问题时可以临时包一层记录出站域名，但**改完要还原**，不要留下
  会破坏 stdout 的 wrapper。
