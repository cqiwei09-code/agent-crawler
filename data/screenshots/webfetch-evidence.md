# Web Search + Web Fetch 工具调用证据（2026-11-30）

本轮证据全部来自真实运行，未手工拼接任何画面：

- 运行入口是本项目的命令行聊天宿主 `node lib/main.js`（全局命令 `crawler`
  同一入口，Cordis 宿主组合见 `src/main.ts`），不是 Codex、Hermes、
  Claude Code 或其他 Agent 框架；代码在 `src/app/cli.ts` / `src/app/run.ts`
  / `src/app/tui.ts`，无任何第三方 Agent 依赖（`package.json` 仅依赖
  `@deepseek-ai/cordis`、`@mariozechner/pi-tui`、`yaml`）。
- `cli-chat.png` 是命令行对话形态：shell 提示符下真实敲入
  `crawler --no-tui '<研究请求>'`，stderr 打印 `[tool]` 工具进度，
  stdout 输出中文回答与来源 URL，最后 shell 提示符返回。
- 模型真实调用顺序：`web_search` → `web_fetch` → `web_fetch`（第二次模型
  主动改抓 `.md` 原文，说明抓取结果被回传后参与了推理）。
- trace 中每个 `POST` / `HTTP 200` 都是当次真实出站请求；`web_fetch` 走
  DeepSeek Fetch 后端（`POST https://api.deepseek.com/v1/tools/fetch`），
  `web_search` 并行走 DeepSeek/Tavily/Serper 三个 provider。
- 截图均由真实终端画面渲染：对话图与 TUI 图源自 tmux PTY 中真实运行的
  终端（`capture-pane -e` 帧，见 `cli-chat.txt` / `webfetch-tui-frame.txt`）；
  trace 图的每一行由 `ctx.events.on('session/event')` 与 agent-loop 的
  `onToolCall` / `onToolResult` 钩子在真实执行时打印（见 `cli-trace.txt`）。
- 取证用的运行器与渲染脚本保留在 `data/screenshots/capture/`（一次性脚本，
  不属于项目实现），可复现：先 `pnpm build`，再运行
  `node --import tsx/esm data/screenshots/capture/run.mts "<topic>"`、
  `node data/screenshots/capture/drive-cli.mjs`（命令行对话）与
  `node data/screenshots/capture/drive-tui.mjs`（TUI）。

## 文件

| 文件 | 内容 |
| --- | --- |
| `cli-chat.png` | 命令行对话截图：shell 提示符 → `crawler --no-tui '...'` → `[tool] web_search`/`[tool] web_fetch` 进度 → 中文回答与来源 URL → 提示符返回 |
| `cli-trace.png` | 同一话题的真实执行 trace：工具注册清单（含 web_fetch）、agent-loop 调用、provider HTTP 请求与结果大小 |
| `webfetch-tui.png` | 交互式 TUI 形态的同一真实流程（可选补充） |
| `webfetch-trace.png` | TUI 运行对应的执行 trace（可选补充） |
| `cli-chat.txt` / `webfetch-tui-frame.txt` | 截图对应的原始终端帧（tmux capture-pane -e） |
| `cli-trace.txt` / `webfetch-trace.txt` | trace 截图对应的原始事件文本 |
| `webfetch-answer.md` | 一次性任务的最终回答全文（`--out` 同款输出） |

## 运行命令

```sh
pnpm build
crawler --no-tui "主题"       # 命令行对话形态（cli-chat.png 截图来源）
crawler --tui                 # 交互式 TUI（webfetch-tui.png 截图来源）
node lib/main.js --no-tui "主题" --out data/runs/topic/report.md   # 一次性任务
```

## CLI 对话全文（cli-chat.png 对应）

```text
root@iZ9ywsuqu8czhoZ:~/agent-crawler$ crawler --no-tui '请先调用一次 web_search 搜索 "Tavily Extract API documentation"（count 5），再调用一次 web_fetch 抓取最相关页面原文，最后用不超过 8 行中文总结并给出 URL。'
[tool] web_search {"query": "Tavily Extract API documentation", "count": 5}
[tool] got 3034 chars
[tool] web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract", "max_chars": 8000}
[tool] got 8142 chars
[tool] web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract.md", "max_chars": 7000}
[tool] got 7127 chars
**Tavily Extract API 摘要**
……（完整回答见截图与 cli-chat.txt）
来源：Tavily Extract —https://docs.tavily.com/documentation/api-reference/endpoint/extract
root@iZ9ywsuqu8czhoZ:~/agent-crawler$
```

## Trace 全文（cli-trace.png 对应）

```text
[+ 0.048s] tools registered: web_search, web_fetch, web_fetch_many, read_file
[+ 0.052s] POST https://api.deepseek.com/chat/completions
[+ 0.289s] HTTP 200 | 237ms | https://api.deepseek.com/chat/completions
[+ 1.134s] agentLoop.onToolCall web_search {"query": "Tavily Extract API documentation", "count": 5}
[+ 1.134s] tool.execute.start web_search {"query": "Tavily Extract API documentation", "count": 5}
[+ 1.135s] POST https://api.deepseek.com/v1/tools/search
[+ 1.137s] POST https://api.tavily.com/search
[+ 1.138s] POST https://google.serper.dev/search
[+ 1.531s] HTTP 200 | 395ms | https://api.deepseek.com/v1/tools/search
[+ 1.821s] HTTP 200 | 684ms | https://api.tavily.com/search
[+ 2.235s] HTTP 200 | 1097ms | https://google.serper.dev/search
[+ 2.238s] tool.execute.done | 3034 chars
[+ 2.238s] agentLoop.onToolResult web_search | 3034 chars
[+ 2.239s] POST https://api.deepseek.com/chat/completions
[+ 2.438s] HTTP 200 | 200ms | https://api.deepseek.com/chat/completions
[+ 3.491s] agentLoop.onToolCall web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract", "provider": "auto", "max_chars": 4000}
[+ 3.491s] tool.execute.start web_fetch {"url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract", "provider": "auto", "max_chars": 4000}
[+ 3.492s] POST https://api.deepseek.com/v1/tools/fetch
[+ 3.748s] HTTP 200 | 256ms | https://api.deepseek.com/v1/tools/fetch
[+ 3.790s] tool.execute.done | 4142 chars
[+ 3.790s] agentLoop.onToolResult web_fetch | 4142 chars
[+ 3.791s] POST https://api.deepseek.com/chat/completions
[+ 3.872s] HTTP 200 | 81ms | https://api.deepseek.com/chat/completions
[+ 5.204s] agentLoop.onToolCall web_fetch {"max_chars": 6000, "provider": "auto", "url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract.md"}
[+ 5.204s] tool.execute.start web_fetch {"max_chars": 6000, "provider": "auto", "url": "https://docs.tavily.com/documentation/api-reference/endpoint/extract.md"}
[+ 5.204s] POST https://api.deepseek.com/v1/tools/fetch
[+ 5.325s] HTTP 200 | 121ms | https://api.deepseek.com/v1/tools/fetch
[+ 5.327s] tool.execute.done | 6127 chars
[+ 5.327s] agentLoop.onToolResult web_fetch | 6127 chars
[+ 5.328s] POST https://api.deepseek.com/chat/completions
[+ 5.472s] HTTP 200 | 143ms | https://api.deepseek.com/chat/completions
[+ 8.208s] final answer written to data/screenshots/capture/answer.md (860 chars)
```
