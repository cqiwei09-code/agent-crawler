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
- 多引擎结果聚合；搜索后端 fallback 已在 websearch 插件实现。

## 2. 启动方式

### 2.1 安装与环境

```sh
pnpm install
cp .env.example .env
# 编辑 .env，至少填写当前 LLM provider 的密钥；使用 Tavily 搜索时填写 TAVILY_API_KEY
```

当前环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `LLM_PROVIDER` | 否 | `deepseek`（默认）或 `seed` |
| `DEEPSEEK_API_KEY` | 使用 DeepSeek 时是 | DeepSeek API 密钥 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |
| `SEED_API_KEY` | 使用 Seed 时是 | 火山方舟 API Key |
| `SEED_BASE_URL` | 否 | 默认 `https://ark.cn-beijing.volces.com/api/v3` |
| `SEED_MODEL` | 使用 Seed 时是 | Ark endpoint ID 或模型名 |
| `PRESET_FILE` | 否 | 默认 `src/core/preset/standard.yml` |
| `TAVILY_API_KEY` | 使用 Tavily 搜索时是 | Tavily 搜索密钥 |
| `TAVILY_BASE_URL` | 否 | 默认 `https://api.tavily.com` |

搜索工具是否加载、provider 顺序和 fallback 由 preset YAML 决定；TUI 启动前
会先完成 preset 挂载。

配置优先级：

```text
命令行参数 > 进程环境变量 > 工作目录 .env > 默认值
```

第一版继续使用 `.env`，不引入 `~/.agent-crawler/config.json`。原因是当前配置字段很少，
`.env` 已由 `process.loadEnvFile()` 加载，增加第二套配置来源只会提高排错成本。

### 2.2 交互式 TUI

编译后运行（推荐）：

```sh
pnpm build
npm link      # 首次执行，注册全局 crawler 命令
crawler       # 在项目目录直接启动 TUI
```

开发模式：

```sh
pnpm dev --tui
```

启动后：

- `crawler` 运行编译后的 `lib/main.js`，源码改动后需要重新 `pnpm build`；
- `pnpm dev` 仍先执行 `tsc -b`，再通过 `tsx` 运行 `src/main.ts`；
- `--tui` 强制进入 TUI；
- 无主题参数且 stdout 是 TTY 时，默认进入 TUI。

### 2.3 非交互式一次性任务

```sh
crawler "2025 年 AI Agent 产品发布与融资"
```

有主题参数时进入一次性任务模式：

- 不创建 TUI；
- 最终报告写 stdout；
- 工具进度写 stderr；
- 进程退出码：`0` 成功，`1` 运行失败，`2` 参数错误。

建议同时支持输出到文件：

```sh
crawler "主题" --out data/runs/20261116-153000-topic/report.md
```

### 2.4 非交互式后台任务

后台任务仍然是一次性进程，只是由 shell 或 tmux 托管，不增加常驻调度器。

推荐 tmux：

```sh
mkdir -p data/runs/20261116-153000-topic
tmux new-session -d -s crawler \
  'crawler "主题" --out data/runs/20261116-153000-topic/report.md \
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
nohup crawler "主题" \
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

## 3. TUI 交互设计

视觉布局和样式约束已迁移到 [tui-style.md](tui-style.md)；本节只定义交互行为。

### 3.1 界面结构

- **Header**：显示应用名、provider/model、工作目录和可用命令入口。
- **Transcript**：显示用户消息、工具调用状态、`Thinking...` 和 assistant 回答。
- **Input**：底部多行输入框；空输入不提交。
- **Status**：显示当前工具、耗时、token 使用量和可选成本；不可用数据显示 `—`。
- **Session line**：显示 session 创建和运行状态。

### 3.2 键位

| 键 | 行为 |
| --- | --- |
| `Enter` | 发送问题 |
| `Shift+Enter` | 输入换行（以 pi-tui Editor 实际 API 为准） |
| `Esc` / `Ctrl+C` | 取消当前请求；空闲时 `Ctrl+C` 退出 |
| `Ctrl+D` | 退出 |
| `exit` / `quit` | 退出 |
| `↑` / `↓` | 浏览历史输入或历史记录 |
| `Ctrl+End` | 跳到最新消息 |
| `/copy` | 复制最近一条 assistant 回答；第一版不支持鼠标点击复制 |

### 3.3 内置命令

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

### 3.4 与当前非流式 LLM 的关系

当前 `ctx.llm.complete()` 是非流式调用。第一版 TUI：

- 发送后显示 `Thinking...`；
- 收到完整 assistant 结果后一次性渲染 Markdown；
- 工具调用和结果通过 `onToolCall` / `onToolResult` 更新工具行和 status；
- 不承诺逐 token 输出；
- token 使用量来自当前 `LlmResult.usage`；上下文百分比和成本只有在数据源明确时展示。

后续 `LlmService` 支持流式时，再增加增量渲染，不改 Core 的 Agent Loop 接口。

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
  LLM_PROVIDER=deepseek
  DEEPSEEK_API_KEY=
  DEEPSEEK_BASE_URL=https://api.deepseek.com
  DEEPSEEK_MODEL=deepseek-flash
  PRESET_FILE=src/core/preset/standard.yml
  TAVILY_API_KEY=
  TAVILY_BASE_URL=https://api.tavily.com

src/core/preset/standard.yml
  web-search-service / providers / tools
```

规则：

- `.env` 不进入 Git；
- 不在日志或 TUI 中输出密钥；
- 缺少当前 LLM provider 或 provider 插件所需密钥时，启动失败并提示；
- `.env` 和 preset 都在启动时读取，修改后需要重启 TUI；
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
- 输入问题后能看到工具进度和最终回答；
- `Esc` / `Ctrl+C` 取消当前请求，`Ctrl+D` 退出；
- 缺少 API key 时有明确错误，不显示密钥；
- 视觉样式和布局验收见 [tui-style.md](tui-style.md)。

一次性模式：

- `crawler "主题"` 不启动 TUI，stdout 输出最终文本；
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
- 多搜索后端结果聚合；
- 定时抓取、daemon、任务队列；
- 运行中断点恢复；
- Web UI；
- 会话事件持久化数据库。

这些能力在 Core 和产品边界确认后再单独设计。
