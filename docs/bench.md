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
{"seq":2,"turn":1,"time":1788048000050,"role":"tool","name":"write_file","arguments":{},"result":"..."}
{"seq":3,"turn":1,"time":1788048000120,"role":"assistant","content":"42"}
```

规则：

- `seq` 从 0 连续编号；
- `turn` 从 1 开始，首轮前的系统提示用 0；
- `time` 是 Unix 毫秒；
- role 只能是 `system` / `user` / `context` / `assistant` / `tool`；
- 每次 tool 调用在同一条记录里填 `name`、对象 `arguments`、`result`；
- 附件只保留编号，**不要写带签名的链接**。

## 4. 我们的实现

### 4.1 入口

`src/app/cli.ts` 识别 bench 三参数，`src/main.ts` 分发到 `runBenchMain`。

### 4.2 组装

`src/app/bench.ts` 的 `runBenchMain` 构建最小宿主：

```text
LlmService
deepseek provider  ← 用 Runner 给的 baseURL 和 key
SystemPrompt / SessionStore / ToolRegistry / AgentLoop / AgentService
PresetRegistry ← 挂 src/app/presets/bench.yml
```

bench preset 不依赖 Tavily/Serper key，只用 HTTP 抓取 + Firecrawl（Keyless）。

### 4.3 模型名

Runner 不传模型名，由 `BENCH_MODEL` 环境变量指定，默认 `deepseek-flash`。
从 Runner 的 key（base64）里能看到实际模型是 `deepseek-v4.1-flash`。

### 4.4 附件

`src/app/bench-attachments.ts` 从 prompt 里提取：

- `![label](url)` → 下载 → 附件服务 → 作为图片输入；
- `[label](url)` → 下载到工作目录 → 提示词里写路径，模型用 `read_file` 读。

### 4.5 轮数

bench 任务需要多步检索，默认 24 轮不够。`runBench` 传 `maxRounds: 60`。

## 5. 已知问题

### 5.1 附件下载 403

Runner 的附件 URL 带一次性 ticket：

```text
https://bench.ainami.tech:3071/assets/<run>/<ws>/0?ticket=<signed>
```

实测下载返回：

```json
{"code":"denied","message":"权限不足或授权已失效"}
```

带 session token 也一样。推测 ticket 被 Runner 先消费（用于判分），或有时效。
影响「根据索引图找到」类题目——模型看不到图，只能靠文字线索。

### 5.2 耗时接近上限

实测单题耗时 50–149 秒，平台上限 180 秒。多步题余量不大。

### 5.3 平台 502

一次运行中出现 `502 Bad Gateway`，属于平台侧问题，可用 `--resume` 续跑。

## 6. 跑分命令

```sh
harness-bench run --data-id websearch-bench@v1 -- crawler
harness-bench run --data-id websearch-bench@v1 --rerun -- crawler
harness-bench run --resume <run_id>
```

`--data-id` 选 Bench 版本，`--rerun` 新开一轮，`--resume` 按 run_id 续跑。

## 7. 调试注意事项

**不要用重定向 stdout 的 wrapper 调试**。Runner 从 Agent 的 stdout 读
`<hb_result>`；把 stdout 重定向到文件会让它收到空输出，显示 `output_error`，
而程序本身可能完全正常。

正确做法是把日志写 stderr，stdout 只留结果标记。
