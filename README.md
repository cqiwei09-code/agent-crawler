# Agent Crawler

一个最小可运行的聚焦网络研究 Agent。它在 Cordis 插件上下文中组合
DeepSeek 模型和 `web_search`、`web_fetch`、`read_file` 三个工具，
围绕一个主题完成“搜索 → 抓取 → 筛选 → 整理来源”的闭环。

## 文档

- [Cordis 爬虫教程](docs/cordis-tutorial.md)：从第一个插件开始，逐步实现
  有并发上限、能去重、可定时持续抓取并优雅停止的爬虫 Agent。

## 快速开始

```sh
pnpm install
cp .env.example .env     # 填入密钥
pnpm build
pnpm crawler "Cordis 的插件模型"
```

开发时用 `pnpm dev "<主题>"`（先增量编译，再用 tsx 直接运行源码）。

密钥与配置：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | DeepSeek API 密钥 |
| `TAVILY_API_KEY` | 使用 `web_search` 时是 | Tavily 搜索密钥 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |

CLI 会自动读取工作目录下的 `.env`。

## 测试

```sh
pnpm test
```

测试位于 `test/web-fetch.test.ts`，覆盖：

- 通过本地 HTTP 服务验证 HTML 标题与正文提取；
- 实时访问 `https://www.baidu.com/`，验证标题和正文能被提取；
- 实时访问 `https://www.ncat1.app/`，确认该站点的 `850` 反爬挑战页会被
  `web_fetch` 识别成明确错误，而不是误报为正文。

## 工作流程

1. CLI 创建 Cordis `Context`，依次加载工具注册表、三个工具插件和 Agent 插件。
2. Agent 把主题交给 DeepSeek，模型通过 `tools` 选择工具。
3. 模型调用 `web_search` 找候选来源，再调用 `web_fetch` 读取相关页面；
   涉及本地资料时调用 `read_file`。
4. 工具结果追加回对话，最多 8 轮；模型给出带来源的中文结论。
5. CLI 把结论写到标准输出，把工具调用进度写到标准错误。

## 目录职责

```text
agent-crawler/
├── apps/
│   └── cli/
│       └── src/index.ts          # 启动入口：读取环境变量、组合插件、运行主题
├── packages/
│   ├── agent/
│   │   └── src/
│   │       ├── index.ts          # Agent 服务：模型/工具 turn 循环
│   │       └── deepseek.ts       # 非流式 chat completions 请求
│   └── tools/
│       └── src/
│           ├── registry.ts       # ctx.tools：工具注册、schema 与执行
│           ├── web-search.ts     # web_search（Tavily）
│           ├── web-fetch.ts      # web_fetch：HTTP + HTML 转文本
│           └── read-file.ts      # read_file：工作区内的分段读取
├── docs/
│   └── cordis-tutorial.md        # Cordis 案例教程：并发与持续爬取
├── test/
│   ├── web-fetch.test.ts         # web_fetch 的本地与实时测试
│   └── baidu.html                # 实测抓取的百度 HTML
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
└── tsconfig.json
```

- `apps/cli` 只负责组合与命令行交互，不包含业务逻辑。
- `packages/agent` 只依赖 `ctx.tools` 这个服务边界，不导入任何具体工具。
- `packages/tools` 中每个能力是一个独立 Cordis 插件；具体服务商的调用
  只留在对应工具插件内部。

## 当前边界

- 模型请求是非流式的，一次运行最多 8 轮；超时分别为模型 120 秒、
  抓取 20 秒、搜索 30 秒。
- `web_fetch` 只返回可读文本，不处理 PDF、图片和 JavaScript 渲染的页面。
- `read_file` 只读 UTF-8 文本，路径限制在启动时的工作目录内。
- 没有 session、持久化、配置加载器和多模型适配层；每次运行都是新对话。

## 后续可做

- 流式输出模型增量，改善长回答的等待体验。
- 给 `web_search` 增加其他搜索服务商，作为另一个工具插件接入。
- 按 [Cordis 爬虫教程](docs/cordis-tutorial.md) 的队列与调度模式，把持续
  爬取做成独立插件，再让 Agent 消费页面事件。
- 出现真实复用需求后，再拆分 session、prompt 或 provider 边界。
