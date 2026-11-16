# TUI 风格约束

本文只定义 `src/app/tui.ts` 的视觉风格和布局约束。交互行为、启动方式、后台任务、
环境配置和数据目录见 [tui.md](tui.md)。

参考基准：pi-tui 1.4.0 的全屏终端风格。目标是清晰、低干扰、适合长时间阅读，
不使用 Web UI 或 React。

## 1. 视觉稿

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

## 2. 布局

- 全屏终端界面，顶部是固定 header，底部是输入框和两行 status bar。
- header 左侧：品牌/ASCII logo、应用名、provider/model、工作目录。
- header 右侧：`Welcome`、模型或主题提示、`Commands` 列表。
- 中间是 transcript：用户 prompt 卡片、工具调用行、Thinking 状态和 Markdown 回答。
- 底部输入框使用单线/圆角边框，保留光标和基本编辑能力。
- transcript 内容超过可视高度时纵向滚动，不挤压输入框和状态栏。

## 3. 视觉层级

- 背景使用终端默认深色，不强制覆盖用户主题。
- 主色只用于 logo、状态点和关键提示；正文保持高对比度。
- 边框、缩进和空行负责层级，不用表格模拟卡片。
- 工具进度与最终报告视觉分离，避免模型输出被工具日志污染。
- 颜色不可用时，所有信息仍能通过文本、缩进和符号理解。

## 4. 组件样式

- **Header panel**：单线边框；左侧品牌区，右侧 Welcome/Commands 区。
- **Session line**：如 `✓ New session started`，使用低强调状态色。
- **Prompt card**：用户输入放在带背景色的卡片中，右上角显示 `[Copy]`；保留换行。
- **Tool call row**：绿色状态点 + 工具名 + 参数；下一行显示
  `Done · N results · 耗时`。运行中显示 `Running`，失败显示红色状态和简短原因。
- **Thinking indicator**：模型请求期间显示 `Thinking...` 或等价状态。
- **Markdown transcript**：标题、列表、引用、链接和代码块保持可读；代码块/引用块有独立
  边框和 `[Copy]`。
- **Status bar**：第一行显示工作目录、git 分支、当前工具耗时；第二行显示
  provider/model、工具状态、token 使用量和可选成本。不可用的数据统一显示 `—`。
- **Jump hint**：长对话中提供 `Ctrl+End` 跳到最新消息的提示。

## 5. 窄终端规则

- 优先保证输入框和 status bar 可见。
- header 可折叠为一行，Commands 面板可隐藏。
- 工具参数超宽时截断，完整内容留在运行日志或 Markdown。
- 不使用必须横向滚动才能理解的核心信息。

## 6. 样式验收

- 顶部 header 显示品牌、provider/model、工作目录和 Commands。
- 用户输入显示为带 `[Copy]` 的 prompt 卡片。
- 工具调用显示名称、参数、完成状态和耗时。
- assistant 正文按 Markdown 渲染，代码/引用块带复制入口。
- 底部输入框和两行 status bar 在窄终端仍可见。
- 不可用的 token、上下文百分比或成本显示 `—`，不伪造数值。

## 7. 非目标

- 不做 Web UI、React 渲染或浏览器主题。
- 不追求逐像素复刻 pi-tui 1.4.0。
- 不在第一版实现复杂动画、图片或鼠标交互。
- 不把视觉样式写进 `src/core`。
