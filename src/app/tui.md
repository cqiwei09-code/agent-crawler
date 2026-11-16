# 命令行聊天与任务运行设计

本文定义 `src/app` 的交互层设计，不改当前 Core。Core 仍提供：

```text
AgentService.run() / open()
AgentLoop
ctx.llm / ctx.sessions / ctx.tools / ctx.systemPrompt
```

`src/main.ts` 继续作为 Cordis 组合根；`src/app` 只负责命令行解析、TUI 和一次性任务执行，
不把 UI 逻辑写进 Core。

## 1. 目标

支持两种运行方式：

1. **交互式 TUI 聊天**：类似 pi-tui 的终端界面，显示对话、工具进度、状态和输入框。
2. **非交互式一次性任务**：适合前台运行或后台运行，结果写入 `data/`。

第一版不做：

- 常驻 daemon、定时任务或任务队列；
- 数据库、持久化事件库；
- 多用户 Web UI；
- 流式模型输出（当前 LLM 是非流式 `complete()`）；
- 自动切换搜索后端或多引擎聚合。

## 2. 启动方式

### 2.1 安装与环境

```sh
pnpm install
cp .env.example .env
# 编辑 .env，至少填写 DEEPSEEK_API_KEY；使用 web_search 时填写 TAVILY_API_KEY
```

当前环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | DeepSeek API 密钥 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |
| `TAVILY_API_KEY` | `web_search` 需要 | Tavily 搜索密钥 |

配置优先级：

```text
命令行参数 > 进程环境变量 > 工作目录 .env > 默认值
```

第一版继续使用 `.env`，不引入 `~/.agent-crawler/config.json`。原因是当前配置字段很少，
`.env` 已由 `process.loadEnvFile()` 加载，增加第二套配置来源只会提高排错成本。

### 2.2 交互式 TUI

开发模式：

```sh
pnpm dev --tui
```

编译后运行：

```sh
pnpm build
pnpm crawler --tui
```

启动后：

- `pnpm dev` 仍先执行 `tsc -b`，再通过 `tsx` 运行 `src/main.ts`；
- `pnpm crawler` 运行 `lib/main.js`；
- `--tui` 强制进入 TUI；
- 无主题参数且 stdout 是 TTY 时，默认进入 TUI。

### 2.3 非交互式一次性任务

```sh
pnpm crawler "2025 年 AI Agent 产品发布与融资"
```

有主题参数时进入一次性任务模式：

- 不创建 TUI；
- 最终报告写 stdout；
- 工具进度写 stderr；
- 进程退出码：`0` 成功，`1` 运行失败，`2` 参数错误。

建议同时支持输出到文件：

```sh
pnpm crawler "主题" --out data/runs/20261116-153000-topic/report.md
```

### 2.4 非交互式后台任务

后台任务仍然是一次性进程，只是由 shell 或 tmux 托管，不增加常驻调度器。

推荐 tmux：

```sh
mkdir -p data/runs/20261116-153000-topic
tmux new-session -d -s crawler \
  'pnpm crawler "主题" --out data/runs/20261116-153000-topic/report.md \
   > data/runs/20261116-153000-topic/run.log 2>&1'
```

查看：

```sh
tmux attach -t crawler
# 或
tail -f data/runs/20261116-153000-topic/run.log
```

不装 tmux 时可以使用：

```sh
nohup pnpm crawler "主题" \
  --out data/runs/20261116-153000-topic/report.md \
  > data/runs/20261116-153000-topic/run.log 2>&1 &
echo $!
```

后台运行约束：

- 必须有主题参数和输出文件；
- 不依赖 stdin；
- 所有进度写入日志；
- 一次运行结束进程即退出；
- 不提供暂停、恢复、定时或任务数据库；
- 需要停止时按 PID 或 tmux session 终止。

## 3. TUI 设计

TUI 参考 pi-tui 的全屏终端风格：深色背景、顶部品牌/欢迎面板、消息卡片、工具调用行、
Markdown 正文、底部输入框和两行状态栏。视觉上接近 pi-tui 1.4.0，不使用 Web UI 或 React。

### 3.1 视觉稿

```text
┌ Agent Crawler v0.1.0 ───────────────────────────────────────────────┐
│                                                                      │
│      █████╗      Agent Crawler                 Welcome               │
│     ██╔══██╗     Research, fetch, trace        Ask a research topic  │
│     ███████║                                  ───────────────────    │
│     ██╔══██║                                  Commands                │
│     ██║  ██║                                  /help                  │
│     ╚═╝  ╚═╝                                  /status                │
│                                               /session               │
│  deepseek / deepseek-flash                    /copy                  │
│  /path/to/agent-crawler                       /exit                  │
└──────────────────────────────────────────────────────────────────────┘

✓ New session started

╭──────────────────────────────────────────────────────────────────────╮
│ 你的任务：查询最近有哪些 AI Agent 产品发布，并列出发布时间和来源。    │
│                                                                      │
│ 要求：中文报告；每条事实必须有来源。                                  │
│                                                              [Copy]  │
╰──────────────────────────────────────────────────────────────────────╯

● web_search("2025 AI Agent product launches")
  ⎿  Done · 6 results · 1.2s

● web_fetch("https://example.com/...")
  ⎿  Done · 1 page · 620ms

Thinking...

1. **产品发布**
   来源：Example News，2025-09-12。
   证据：“Company X announced ...”

╭─ text ─────────────────────────────────────────────────────────────╮
│ 示例代码或引用文本                                                  │
│                                                              [Copy]  │
╰────────────────────────────────────────────────────────────────────╯

╭──────────────────────────────────────────────────────────────────────╮
│ >                                                                    │
╰──────────────────────────────────────────────────────────────────────╯

D:\...\agent-crawler  main  done 4s        [████░░░░] 5.7% · 11k/200k
deepseek · deepseek-flash · tools ready    ↑23k · ↓103 · $0.000
```

### 3.2 组件

- **Header panel**：左侧品牌/ASCII logo、应用名、当前 provider/model、工作目录；右侧
  `Welcome`、模型或主题提示和 `Commands` 列表。边框使用单线框，强调色只用于 logo、
  状态点和关键提示。
- **Session line**：如 `✓ New session started`，用于提示 session 生命周期。
- **Prompt card**：用户的主题/问题放在带背景色的卡片中，右上角提供 `[Copy]`；多行文本
  保留换行。
- **Tool call row**：绿色状态点 + 工具名 + 参数；下一行显示 `Done · N results · 耗时`，
  运行中显示 `Running`，失败显示红色状态和简短原因。
- **Thinking indicator**：模型请求期间显示 `Thinking...` 或等价状态，不把临时状态写进
  最终回答。
- **Markdown transcript**：assistant 正文按 Markdown 渲染；代码块/引用块有独立边框和
  `[Copy]`；终端不支持颜色或宽字符时回退纯文本。
- **Input**：底部带边框的多行编辑器，空输入不提交；输入中保留光标和基本编辑能力。
- **Status bar**：第一行显示工作目录、git 分支、当前工具耗时；第二行显示 provider/model、
  工具状态、token 使用量和可选成本。上下文窗口、percentage、成本在数据不可用时显示
  `—`，不要伪造数值。
- **Jump hint**：可使用 `Ctrl+End` 跳到最新消息，和 pi-tui 的长对话浏览习惯一致。

### 3.3 键位

| 键 | 行为 |
| --- | --- |
| `Enter` | 发送问题 |
| `Shift+Enter` | 输入换行（以 pi-tui Editor 实际 API 为准） |
| `Esc` / `Ctrl+C` | 取消当前请求，不退出应用 |
| `Ctrl+D` | 退出 |
| `exit` / `quit` | 退出 |
| `↑` / `↓` | 浏览历史输入或历史记录 |
| `Ctrl+End` | 跳到最新消息 |
| `[Copy]` / `/copy` | 复制当前 prompt 或最近回答 |

### 3.4 内置命令

第一版保留：

```text
/help     查看快捷键、命令和状态说明
/status   查看 model、session、工具、token 和当前运行状态
/session  查看当前 session 标识和运行产物路径
/copy     复制最近一条 assistant 回答
/clear    清空当前 TUI 记录，不删除运行时文件
/model    查看当前 model；第一版不做运行中切换
/exit     退出
```

不在 TUI 中提供工具注册、provider 切换或 Core 配置编辑。命令应以 `/` 开头，
普通文本才进入 Agent Loop。

### 3.5 与当前非流式 LLM 的关系

当前 `ctx.llm.complete()` 是非流式调用。第一版 TUI：

- 发送后显示 `Thinking...`；
- 收到完整 assistant 结果后一次性渲染 Markdown；
- 工具调用和结果通过 `onToolCall` / `onToolResult` 更新工具行和 status bar；
- 不承诺逐 token 输出；
- token 使用量来自当前 `LlmResult.usage`；上下文百分比和成本只有在数据源明确时展示。

后续 `LlmService` 支持流式时，再增加增量渲染，不改 Core 的 Agent Loop 接口。

### 3.6 视觉规则

- 背景使用终端默认深色，不强制覆盖用户主题。
- 主色控制在少量紫色/绿色状态强调，正文保持高对比度。
- 不使用表格模拟卡片；边框、缩进和空行负责层级。
- 窄终端优先保证输入框和状态栏可见，header 可折叠为一行。
- 工具进度与最终报告视觉分离，避免模型输出被工具日志污染。

## 4. 库选型

### 4.1 TUI

选择：

```text
@mariozechner/pi-tui@0.73.1
```

理由：

- 与 pi-tui 的终端布局、输入编辑器、文本流和状态组件风格一致；
- Node/TypeScript 技术栈匹配；
- 不引入 React/浏览器渲染栈；
- 适合当前单进程 CLI，不需要 Web UI。

安装和 API 使用前，先按该版本 README 核对组件导出和 Node 版本要求；设计文档不假设未验证的 API 名称。

### 4.2 参数解析

使用 Node 内置 `node:util.parseArgs`，不新增 CLI 依赖。

```text
--tui             强制交互式 TUI
--no-tui         强制一次性模式；无主题时退出并打印 usage
--out <path>     报告输出路径
--json           输出结构化运行结果到 stdout
--help           帮助
```

### 4.3 后台进程

不引入进程管理库：

- 本地开发推荐 `tmux`；
- 简单脚本使用 `nohup` + `&`；
- 不内置 daemon、调度器或任务数据库。

### 4.4 日志

第一版使用普通文本 `run.log`：

```text
[2026-11-16T15:30:00+08:00] start topic=...
[tool] web_search ...
[tool] web_fetch ...
[2026-11-16T15:31:12+08:00] finish exit=0
```

不引入日志框架。需要结构化日志时再增加。

## 5. 环境配置

当前配置来源保持简单：

```text
.env
  DEEPSEEK_API_KEY=
  DEEPSEEK_BASE_URL=https://api.deepseek.com
  DEEPSEEK_MODEL=deepseek-flash
  TAVILY_API_KEY=
```

规则：

- `.env` 不进入 Git；
- 不在日志或 TUI 中输出密钥；
- 缺少 `DEEPSEEK_API_KEY` 时启动失败并提示；
- 缺少 `TAVILY_API_KEY` 时允许启动 TUI，但 `web_search` 调用时报错；
- 第一版不读取 `~/.dsh/config.json` 或 `~/.agent-crawler/config.json`。

## 6. 数据目录

运行产物放在项目工作目录下：

```text
data/
├── runs/
│   └── 20261116-153000-topic-slug/
│       ├── report.md       # 最终中文报告
│       ├── run.json         # 主题、model、耗时、退出码、工具统计
│       └── run.log          # 进度和错误日志
└── tmp/                     # 可选：单次运行的临时文件
```

规则：

- `data/` 后续加入 `.gitignore`；
- 不建立数据库或持久化 session 事件库；
- 不自动删除历史运行目录；
- 失败任务保留 `run.log`，便于排查；
- 报告和日志不包含 API 密钥；
- 第一版不做断点恢复。

## 7. 代码落点

后续实现建议：

```text
src/app/
├── cli.ts       # parseArgs、模式选择、启动参数
├── tui.ts       # pi-tui 视图、输入和状态
├── run.ts       # 一次性任务的 stdout/stderr/文件输出
└── tui.md       # 本文
```

职责边界：

- `src/main.ts`：Cordis 组合根和模式分发；
- `src/app/cli.ts`：只解析参数，不创建 Core 服务；
- `src/app/tui.ts`：只依赖 `AgentService` / `AgentConversation`，不 import 具体工具；
- `src/app/run.ts`：一次性任务执行；
- `src/core`：不感知 TUI、文件输出和后台任务。

## 8. 验收标准

交互模式：

- `pnpm dev --tui` 可以进入全屏 TUI；
- 顶部显示品牌、provider/model、工作目录、Welcome 和 Commands；
- 用户输入显示为带 `[Copy]` 的 prompt 卡片；
- assistant 正文按 Markdown 渲染，代码/引用块带复制入口；
- 工具调用显示名称、参数、完成状态和耗时；
- 底部输入框和两行 status bar 在窄终端仍可见；
- `Ctrl+End` 跳到最新消息，`Esc` 取消当前请求，`Ctrl+D` 退出；
- 缺少 API key 时有明确错误，不显示密钥。

一次性模式：

- `pnpm crawler "主题"` 不启动 TUI，stdout 输出最终文本；
- `--out` 能把报告写入指定路径；
- 退出码符合 `0/1/2` 约定。

后台模式：

- tmux 或 nohup 启动后进程不依赖 TTY；
- `run.log` 持续写入；
- 进程结束后退出码可被 shell 检查；
- 不产生数据库或常驻进程。

## 9. 暂不实现

- TUI 内切换模型/provider；
- 流式 token 渲染；
- 多搜索后端自动切换；
- 定时抓取、daemon、任务队列；
- 运行中断点恢复；
- Web UI；
- 会话事件持久化数据库。

这些能力在 Core 和产品边界确认后再单独设计。
