# Web Search + Web Fetch 工具调用证据（2026-11-30）

本轮证据全部来自一次真实运行，未手工拼接任何画面：

- 运行入口是本项目的命令行聊天宿主 `node lib/main.js`（`crawler` 同一入口，
  Cordis 宿主组合见 `src/main.ts`），不是 Codex、Hermes、Claude Code 或其他
  Agent 框架；TUI 代码在 `src/app/tui.ts`，无任何第三方 Agent 依赖
  （`package.json` 仅依赖 `@deepseek-ai/cordis`、`@mariozechner/pi-tui`、`yaml`）。
- 模型真实调用顺序：`web_search` → `web_fetch` → `web_fetch`（第二次模型
  主动改抓 `.md` 原文，说明抓取结果被回传后参与了推理）。
- trace 中每个 `POST` / `HTTP 200` 都是当次真实出站请求；`web_fetch` 走
  DeepSeek Fetch 后端（`POST https://api.deepseek.com/v1/tools/fetch`），
  `web_search` 并行走 DeepSeek/Tavily/Serper 三个 provider。
- 截图由真实终端画面渲染：TUI 图源自 tmux PTY 中真实运行的 TUI
  （`capture-pane -e` 帧，见 `webfetch-tui-frame.txt`）；trace 图的每一行
  由 `ctx.events.on('session/event')` 与 agent-loop 的 `onToolCall` /
  `onToolResult` 钩子在真实执行时打印（见 `webfetch-trace.txt`）。
- 取证用的运行器与渲染脚本保留在 `data/screenshots/capture/`（一次性脚本，
  不属于项目实现），可复现：先 `pnpm build`，再运行
  `node --import tsx/esm data/screenshots/capture/run.mts "<topic>"` 与
  `node data/screenshots/capture/drive-tui.mjs`。

## 文件

| 文件 | 内容 |
| --- | --- |
| `webfetch-tui.png` | TUI 真实画面：`● web_search` + 两次 `● web_fetch` 调用行、参数、耗时、中文总结与来源 URL |
| `webfetch-trace.png` | 真实执行 trace：工具注册清单（含 web_fetch）、agent-loop 调用、provider HTTP 请求与结果大小 |
| `webfetch-tui-frame.txt` | TUI 截图对应的原始终端帧（tmux capture-pane -e） |
| `webfetch-trace.txt` | trace 截图对应的原始事件文本 |
| `webfetch-answer.md` | 该次运行的最终回答全文（`--out` 同款输出） |

## 运行命令

```sh
pnpm build
node lib/main.js --tui        # TUI 交互（截图来源）
node lib/main.js --no-tui "主题" --out data/runs/topic/report.md   # 一次性任务
```

## Trace 全文

```text
[+ 0.051s] tools registered: web_search, web_fetch, web_fetch_many, read_file
[+ 0.056s] POST https://api.deepseek.com/chat/completions
[+ 0.250s] HTTP 200 | 194ms | https://api.deepseek.com/chat/completions
[+ 1.162s] agentLoop.onToolCall web_search {"query": "Tavily Extract API documentation", "count": 5}
[+ 1.162s] tool.execute.start web_search {"query": "Tavily Extract API documentation", "count": 5}
[+ 1.164s] POST https://api.deepseek.com/v1/tools/search
[+ 1.165s] POST https://api.tavily.com/search
[+ 1.166s] POST https://google.serper.dev/search
[+ 1.620s] HTTP 200 | 456ms | https://api.deepseek.com/v1/tools/search
[+ 1.932s] HTTP 200 | 767ms | https://api.tavily.com/search
[+ 3.655s] HTTP 200 | 2488ms | https://google.serper.dev/search
[+ 4.416s] tool.execute.done | 3031 chars
[+ 4.416s] agentLoop.onToolResult web_search | 3031 chars
[+ 4.416s] POST https://api.deepseek.com/chat/completions
[+ 4.553s] HTTP 200 | 137ms | https://api.deepseek.com/chat/completions
[+ 5.636s] agentLoop.onToolCall web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract", "provider": "auto", "max_chars": 6000}
[+ 5.636s] tool.execute.start web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract", "provider": "auto", "max_chars": 6000}
[+ 5.638s] POST https://api.deepseek.com/v1/tools/fetch
[+ 5.805s] HTTP 200 | 167ms | https://api.deepseek.com/v1/tools/fetch
[+ 5.839s] tool.execute.done | 6142 chars
[+ 5.839s] agentLoop.onToolResult web_fetch | 6142 chars
[+ 5.839s] POST https://api.deepseek.com/chat/completions
[+ 5.955s] HTTP 200 | 115ms | https://api.deepseek.com/chat/completions
[+ 6.810s] agentLoop.onToolCall web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract.md", "provider": "auto", "max_chars": 8000}
[+ 6.810s] tool.execute.start web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract.md", "provider": "auto", "max_chars": 8000}
[+ 6.811s] POST https://api.deepseek.com/v1/tools/fetch
[+ 6.915s] HTTP 200 | 104ms | https://api.deepseek.com/v1/tools/fetch
[+ 6.917s] tool.execute.done | 8127 chars
[+ 6.917s] agentLoop.onToolResult web_fetch | 8127 chars
[+ 6.918s] POST https://api.deepseek.com/chat/completions
[+ 7.310s] HTTP 200 | 392ms | https://api.deepseek.com/chat/completions
[+ 9.543s] final answer written to data/screenshots/capture/answer.md (786 chars)
```
