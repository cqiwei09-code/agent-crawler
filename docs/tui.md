# 命令行聊天与任务运行

`src/app` 负责三件事：解析命令行、跑交互式 TUI、执行一次性任务。它不改 Core，
Core 提供：

```text
AgentService.run() / open()
AgentLoop
ctx.llm / ctx.sessions / ctx.tools / ctx.systemPrompt
```

`src/main.ts` 仍然是 Cordis 组合根。UI 逻辑不写进 Core。

## 1. 两种运行方式

1. **交互式 TUI**：类似 pi-tui 的终端界面，显示对话、工具进度、状态和输入框。
2. **一次性任务**：前台或后台运行，结果写 stdout 或文件。

不做：常驻 daemon、定时任务、任务队列、数据库、多用户 Web UI、流式输出。

## 2. 启动

### 2.1 安装

```sh
pnpm install
cp .env.example .env
# 至少填写当前 LLM provider 的密钥
```

环境变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `LLM_PROVIDER` | 否 | `deepseek`（默认）或 `seed` |
| `DEEPSEEK_API_KEY` | 用 DeepSeek 时是 | DeepSeek 密钥 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |
| `SEED_API_KEY` | 用 Seed 时是 | 火山方舟 API Key |
| `SEED_BASE_URL` | 否 | 默认 `https://ark.cn-beijing.volces.com/api/v3` |
| `SEED_MODEL` | 用 Seed 时是 | Ark endpoint ID 或模型名 |
| `PRESET_FILE` | 否 | 默认 `src/core/preset/standard.yml` |
| `TAVILY_API_KEY` | 标准 preset 下是 | Tavily Search / Extract |
| `TAVILY_BASE_URL` | 否 | 默认 `https://api.tavily.com` |
| `SERPER_API_KEY` | 否 | 配置后启用 Serper |
| `SERPER_BASE_URL` | 否 | 默认 `https://google.serper.dev` |
| `SERPER_SCRAPE_BASE_URL` | 否 | 默认 `https://scrape.serper.dev` |
| `CRAWLER_MEMORY_DIR` | 否 | 覆盖工具经验目录 |

工具是否加载、provider 顺序和策略由 preset 决定；TUI 启动前会先挂载 preset。

配置优先级：

```text
命令行参数 > 进程环境变量 > 工作目录 .env > 默认值
```

继续用 `.env`，不引入第二套配置文件。

### 2.2 交互式 TUI

```sh
pnpm build
npm link      # 首次执行，注册全局 crawler 命令
crawler       # 在项目目录启动 TUI
```

开发模式：

```sh
pnpm dev --tui
```

几点：

- `crawler` 跑编译后的 `lib/main.js`，改源码后要重新 `pnpm build`；
- `/status` 会显示搜索统计；
- `--tui` 强制进 TUI；
- 不带主题且 stdout 是 TTY 时，默认进 TUI。

### 2.3 一次性任务

```sh
crawler "2025 年 AI Agent 产品发布与融资"
```

- 不创建 TUI；
- 报告写 stdout，工具进度写 stderr；
- 退出码：`0` 成功，`1` 运行失败，`2` 参数错误。

写文件：

```sh
crawler "主题" --out data/runs/20261116-153000-topic/report.md
```

### 2.4 后台任务

后台任务仍是一次性进程，由 shell 或 tmux 托管，不增加常驻调度器。

```sh
mkdir -p data/runs/20261116-153000-topic
tmux new-session -d -s crawler \
  'crawler "主题" --out data/runs/20261116-153000-topic/report.md \
   > data/runs/20261116-153000-topic/run.log 2>&1'
```

不用 tmux 时：

```sh
nohup crawler "主题" \
  --out data/runs/20261116-153000-topic/report.md \
  > data/runs/20261116-153000-topic/run.log 2>&1 &
echo $!
```

约束：必须有主题和输出文件，不依赖 stdin，进度写日志，结束即退出，不做
暂停/恢复/定时。

## 3. TUI 交互

视觉部分见 [tui-style.md](tui-style.md)，这里只讲行为。

### 3.1 界面

- **Header**：应用名、provider/model、工作目录、命令入口；
- **Transcript**：用户消息、工具调用、`Thinking...`、assistant 回答；
- **Input**：底部多行输入框，空输入不提交；
- **Status**：当前工具、耗时、token 和成本，没有数据时显示 `—`。

### 3.2 键位

| 键 | 行为 |
| --- | --- |
| `Enter` | 发送 |
| `Shift+Enter` | 换行 |
| `Esc` / `Ctrl+C` | 取消当前请求；空闲时退出 |
| `Ctrl+D` | 退出 |
| `↑` / `↓` | 浏览历史 |

### 3.3 命令

```text
/help     快捷键和命令说明
/status   model、session、工具、token 和搜索统计
/session  当前 session 信息
/copy     复制最近一条回答
/clear    清空当前 TUI 记录
/model    查看当前 model
/image    把本地图片加入下一条消息：/image data/photo.png
/exit     退出
```

不提供工具注册、provider 切换或 Core 配置编辑。命令以 `/` 开头，普通文本
才进 Agent Loop。

### 3.4 和当前非流式 LLM 的关系

`ctx.llm.complete()` 是非流式的，所以：

- 发送后显示 `Thinking...`；
- 收到完整结果后一次性渲染 Markdown；
- 工具调用通过 `onToolCall` / `onToolResult` 更新；
- 不承诺逐 token 输出；
- token 用量来自 `LlmResult.usage`。

以后支持流式时再加增量渲染，不改 Agent Loop 接口。

## 4. 依赖选择

**TUI**：`@mariozechner/pi-tui@0.73.1`。终端布局、输入编辑器、状态组件风格
一致，Node/TypeScript 技术栈匹配，不引入 React。

**参数解析**：Node 内置 `node:util.parseArgs`，不加依赖。

```text
--tui             强制 TUI
--no-tui          强制一次性模式
--out <path>      报告输出路径
--json            输出 JSON 到 stdout
--help            帮助
```

**后台进程**：不引入进程管理库，用 tmux 或 nohup。

**日志**：普通文本 `run.log`，不引入日志框架。

## 5. 数据目录

```text
data/
├── runs/
│   └── 20261116-153000-topic-slug/
│       ├── report.md
│       ├── run.json
│       └── run.log
└── tmp/
```

规则：`data/` 已在 `.gitignore`；不建数据库；不自动删除历史；失败任务保留
`run.log`；日志不含密钥；不做断点恢复。

## 6. 代码位置

```text
src/app/
├── cli.ts       # parseArgs、模式选择
├── tui.ts       # pi-tui 视图、输入、状态
├── run.ts       # 一次性任务的输出
├── preset-loader.ts
└── preset-resolver.ts
```

边界：

- `src/main.ts`：Cordis 组合根和模式分发；
- `cli.ts`：只解析参数，不创建 Core 服务；
- `tui.ts`：只依赖 `AgentService`，不 import 具体工具；
- `run.ts`：一次性任务执行；
- `src/core`：不感知 TUI、文件输出和后台任务。

## 7. 验收

交互模式：

- `crawler` 能进入 TUI；
- 能看到工具进度和最终回答；
- `Esc` 取消，`Ctrl+D` 退出；
- 缺密钥时有明确错误，不显示密钥。

一次性模式：

- `crawler "主题"` 不启动 TUI；
- `--out` 能写文件；
- 退出码符合 `0/1/2`。

后台模式：

- tmux 或 nohup 启动后不依赖 TTY；
- `run.log` 持续写入；
- 不产生数据库或常驻进程。

## 8. 暂不实现

- TUI 内切换模型或 provider；
- 流式 token 渲染；
- 定时抓取、daemon、任务队列；
- 断点恢复；
- Web UI；
- session 事件持久化。
