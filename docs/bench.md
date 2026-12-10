# Harness Bench 接入

`harness-bench` 是课程评测平台：Runner 在本机启动 Agent，每题一次，提交答案、
轨迹和产物，平台判分。

## 1. 调用协议

Runner 用固定 6 个参数启动 Agent，名字和顺序不可变：

```sh
<程序名> --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
```

| 参数 | 含义 |
| --- | --- |
| `--baseurl` | 本题模型服务地址，向它的 `/chat/completions` 发 POST |
| `--key` | 本题临时凭据，`Authorization: Bearer <key>` |
| `prompt` | 固定子命令，后接一个字符串，原样保留空格、引号、换行和附件链接 |

Runner 在每题的独立临时目录启动 Agent，Agent 结束后读取结果。

## 2. 输出格式

标准输出里用一对标记包住一个 JSON 对象：

```text
[DEBUG] 任意日志
<hb_result>
{
  "answer": "最终答案",
  "outputs": [{"path": "answer.txt", "content": "文件简介"}],
  "trace": "/abs/path/trace.jsonl"
}
</hb_result>
```

| 字段 | 要求 |
| --- | --- |
| `answer` | 字符串 |
| `outputs` | 文件对象数组，无文件填 `[]` |
| `trace` | 本机轨迹文件的**绝对路径** |

标记外可以打日志；每题只能有一组标记；退出码 0 表示成功。

## 3. 轨迹文件

`.jsonl`，每行一个对象：

```json
{"seq":0,"turn":1,"time":1788048000000,"role":"user","content":"..."}
{"seq":1,"turn":1,"time":1788048000040,"role":"assistant","content":""}
{"seq":2,"turn":1,"time":1788048000050,"end_time":1788048000090,"role":"tool","name":"web_search","arguments":{"query":"..."},"result":"..."}
{"seq":3,"turn":1,"time":1788048000120,"role":"assistant","content":"42"}
```

规则：

- `seq` 从 0 连续编号；
- `turn` 从 1 开始，首轮前的系统提示用 0；
- `time`（及可选 `end_time >= time`）是 Unix 毫秒；
- `role` 只能是 `system` / `user` / `context` / `assistant` / `tool`；
- 每次 `tool` 调用在同一条记录里必填非空 `name`、对象 `arguments`、字符串 `result`（缺 `result` 会被本地 `ValidateTrace` 判为 `output_error`）；
- 附件只保留编号，**不要写带 `?ticket=` 签名的链接**。

## 4. 我们的实现

### 4.1 入口与环境变量

`src/main.ts` 先尝试加载当前工作目录 `.env`，再回退加载仓库根目录 `.env`（不覆盖已有环境变量），因此 Runner 在临时目录启动 `crawler` 时仍能读取仓库配置的搜索/抓取凭据。`src/app/cli.ts` 识别 bench 参数并分发到 `runBenchMain`。

### 4.2 组装与自适应 Preset

`src/app/bench.ts` 的 `runBenchMain` 构建宿主并挂载 `src/app/presets/bench.yml`：

```text
LlmService
deepseek provider  ← 用 Runner 给的 baseURL 和 key（带 429/5xx 瞬态重试）
SystemPrompt / SessionStore / ToolRegistry / AgentLoop / AgentService
PresetRegistry ← adaptBenchPreset(src/app/presets/bench.yml)
```

`adaptBenchPreset` 会根据环境变量自动裁剪未配置密钥的后端：

- 仓库 `.env` 配有 `TAVILY_API_KEY` / `SERPER_API_KEY` / `FIRECRAWL_API_KEY` / `DEEPSEEK_API_KEY` 时，完整启用 `web_search`（多源并行去重）与 `web_fetch` 多级回退链；
- 无密钥环境下自动跳过需密钥的后端，退化为直连 `http` 抓取并关闭空的 `web_search`，保证测试与零配置环境稳定运行。

### 4.3 模型名推断

优先级：`BENCH_MODEL` 环境变量 > `inferBenchModel(bench.key)`（从临时凭据 base64url 载荷 `model:<run>:<ws>:<uid>:<exp>:<model>` 解出实际模型名，如 `deepseek-v4.1-flash`）> 默认 `deepseek-flash`。

### 4.4 多模态与文件附件

Runner 注入的附件地址形如：

```text
https://bench.ainami.tech:3071/assets/<run>/<ws>/0?ticket=<signed>
```

注意两点：

1. URL 路径（`/0`）没有 `.png`/`.jpg` 扩展名；
2. `ticket` 自单题启动起约有 **240 秒**有效期（运行期内可直接下载，事后手工重放才会返回 `403`）。

`src/app/bench-attachments.ts` 的 `preparePrompt`：

- 下载后先用 `detectImage`（`sharp` 字节级解码）识别真实图片格式，经 `ctx.attachments.saveImageValidated` 规范化落盘并随首条用户消息作为多模态图片发送（同时保留提示词中的普通网页参考链接供 `web_fetch` 访问）；
- 非图片附件按 `Content-Type` 推断扩展名写入任务工作目录，提示词内注明相对文件名供 `read_file` 读取；
- 全链路用 `scrubSignedUrls` 擦除所有 `?ticket=` 签名参数，避免泄露到 `trace.jsonl`。

### 4.5 并发轨迹配对、超时收束与抗网关抖动

- **并发工具轨迹**：同一轮并行调用多个工具时，`AgentLoop` 透传 `callId`，`runBench` 按 `callId` 配对 `onToolCall` / `onToolResult` 并预置 `result: ''` 与 `end_time`，防止前序工具缺 `result` 触发 `output_error`。
- **软超时与轮数收束**：设置 `maxRounds: 40`、`SOFT_DEADLINE_MS: 140_000` 和 `synthesizeOnLimit: true`。到达轮数或 140 秒软预算时（早于平台 180 秒硬超时），追加一次 `toolChoice: 'none'` 收束请求，基于已收集证据直接生成最终答案。
- **瞬态重试**：`OpenAICompatibleAdapter` 对 `408/429/500/502/503/504` 及瞬态网络错误最多自动重试 3 次。

## 5. 跑分与调试命令

```sh
pnpm build             # 修改代码后必须重新编译（全局 crawler 软链指向 lib/main.js）
harness-bench run --data-id websearch-bench@v1 -- crawler
harness-bench run --data-id websearch-bench@v1 --rerun -- crawler
harness-bench run --resume <run_id>
```

**调试注意事项**：Runner 从 Agent 的 `stdout` 读取 `<hb_result>`；调试日志务必只写 `stderr`，切勿用重定向 `stdout` 的包装脚本。
