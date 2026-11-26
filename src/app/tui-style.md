# TUI 风格约束

本文只定义 `src/app/tui.ts` 的视觉风格和布局约束。交互行为、启动方式、后台任务、
环境配置和数据目录见 [tui.md](tui.md)。

参考基准：`@mariozechner/pi-tui@0.73.1` 的全屏终端组件。目标是清晰、低干扰、
适合长时间阅读，不使用 Web UI 或 React。

## 1. 视觉稿

```text
┌ Agent Crawler v0.1.0 ──────────────────────────────────────────────┐
│                                                                     │
│  █████╗      Agent Crawler                                  Welcome │
│ ██╔══██╗     Research, fetch, trace              Ask a research topic │
│ ███████║                                           ─────────────────── │
│ ██╔══██║                                                      Commands │
│ ╚═╝  ╚═╝                                                         /help │
│                                                                 /status │
│ deepseek / deepseek-flash                                      /session │
│ ~/agent-crawler                                                   /model │
│                                                                   /copy │
│                                                                  /clear │
│                                                                   /exit │
└─────────────────────────────────────────────────────────────────────┘

 ✓ New session started

╭─ you ──────────────────────────────────────────────────────────────╮
│ > 你的任务：查询最近有哪些 AI Agent 产品发布，并列出发布时间和来源。│
│   要求：中文报告；每条事实必须有来源。                              │
╰─────────────────────────────────────────────────────────────────────╯

● web_search("2025 AI Agent product launches")
  ⎿ Done · 620 chars · 1.2s

● web_fetch("https://example.com/...")
  ⎿ Done · 1 page · 620ms

Thinking...

1. **产品发布**
   来源：Example News，2025-09-12。
   证据：“Company X announced ...”

  Enter send · Shift+Enter newline · /help commands
──────────────────────────────────────────────────────────────────────
  (input cursor)
──────────────────────────────────────────────────────────────────────
~/agent-crawler  ·  main  ·  tools ready
deepseek / deepseek-flash  ·  ctx —  ·  tokens —  ·  cost —  ·  Ctrl+D exit
```

## 2. 布局

- 全屏终端界面，顶部是固定 header，底部是输入区、输入提示和两行 status bar。
- header 左侧：品牌/ASCII logo、应用名、provider/model、工作目录。
- header 右侧：`Welcome`、模型或主题提示、`Commands` 列表；右侧保留一个空格
  内边距，避免文字贴住边框。
- 中间是 transcript：用户 prompt 卡片、工具调用行、Thinking 状态和 Markdown 回答。
- 输入区沿用 pi-tui `Editor` 的原生横线样式；第一版不自定义圆角输入框。
- 输入区上方显示一行操作提示；transcript 内容超过可视高度时纵向滚动，不挤压
  输入框和状态栏。

## 3. 视觉层级

- 背景使用终端默认深色，不强制覆盖用户主题。
- 主色只用于 logo、标题、输入框横线、状态点和关键提示；正文保持高对比度。
- 边框、缩进和空行负责层级，不用表格模拟卡片。
- 工具进度与最终报告视觉分离，避免模型输出被工具日志污染。
- 颜色不可用时，所有信息仍能通过文本、缩进和符号理解。
- 不伪造 token、上下文百分比或成本；数据源未接入时统一显示 `—`。

## 4. 组件样式

- **Header panel**：单线边框；左侧彩色 logo 和品牌信息，右侧 Welcome/Commands；
  提供 `/model` 命令入口。窄终端折叠为 provider/model 和工作目录两行。
- **Session line**：如 `✓ New session started`，勾选使用绿色，说明文字使用弱化色。
- **Prompt card**：顶部 `╭─ you ─...`，正文使用 `> ` 起始；保留换行。第一版不放
  假的 `[Copy]` 按钮；`/copy` 复制最近一条 assistant 回答。
- **Tool call row**：状态点 + 工具名 + 参数；下一行显示
  `Done · N chars · 耗时`。运行中使用主色，成功使用绿色，失败使用红色；
  失败依据 Agent Loop 返回的 `Tool error:` 文本识别。
- **Thinking indicator**：模型请求期间显示 `Thinking...`，并保持在工具行下方。
- **Markdown transcript**：标题、列表、引用、链接和代码块保持可读；代码块边框
  使用弱化色。第一版不提供代码块点击复制。
- **Input hint**：显示 `Enter send · Shift+Enter newline · /help commands`，
  不占用输入框内部空间。
- **Status bar**：第一行显示工作目录、git 分支、当前工具；第二行显示
  provider/model、上下文、token、成本和退出提示。不可用的数据统一显示 `—`。

## 5. 窄终端规则

- 优先保证输入区和 status bar 可见。
- header 在宽度不足时折叠为 provider/model 和工作目录，隐藏 logo 和 Commands。
- 工具参数超宽时截断，完整内容留在运行日志或 Markdown。
- 不使用必须横向滚动才能理解的核心信息。
- 输入提示允许换行，但不遮挡编辑器光标。

## 6. 样式验收

- 顶部 header 显示品牌、provider/model、工作目录和 Commands，右侧不贴边。
- 用户输入显示为带 `you` 标签的 prompt 卡片，并保留换行。
- 工具调用显示名称、参数、运行/完成/失败状态、结果大小和耗时。
- assistant 正文按 Markdown 渲染。
- 底部输入提示、输入区和两行 status bar 在窄终端仍可见。
- 不可用的 token、上下文百分比或成本显示 `—`，不伪造数值。
- `NO_COLOR` 下所有信息仍可读。

## 7. 非目标

- 不做 Web UI、React 渲染或浏览器主题。
- 不追求逐像素复刻 pi-tui。
- 第一版不实现鼠标点击 `[Copy]`、代码块复制按钮或自定义编辑器边框。
- 不实现复杂动画、图片或鼠标交互。
- 不把视觉样式写进 `src/core`。
