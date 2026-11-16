# Agent Crawler

一个精简的 Cordis 插件式 Agent 工作区。当前阶段打通最小 Agent Core：
用户给出主题，DeepSeek 选择工具，工具结果回传模型，最后输出中文回答；
每轮消息同时写入 `ctx.sessions` 的事件溯源日志并在内存中派生。也可以进入
交互式对话，在同一个 session 里连续追问。持久化、关系溯源和报告输出尚未
接入。

## 文档

- [Cordis 爬虫教程](docs/cordis-tutorial.md)：从第一个插件开始，逐步实现
  有并发上限、能去重、可定时持续抓取并优雅停止的爬虫 Agent。
- [模块依赖图](docs/module-dependencies.md)：各 Core 模块和工具插件的实际
  依赖关系。
- [产品需求](docs/product-requirements.md)：第一版主题驱动研究的产品行为
  和验收边界。

## 快速开始

```sh
pnpm install
cp .env.example .env     # 填入密钥
pnpm build
pnpm crawler "Cordis 的插件模型"   # 单次主题
pnpm crawler --tui                # 交互式 TUI，Ctrl+D 退出
```

一次性任务可加 `--out` 保存报告：

```sh
pnpm crawler "主题" --out data/runs/topic/report.md
```

开发时用 `pnpm dev "<主题>"`（先编译，再用 tsx 直接运行源码）；不带主题
时 `pnpm dev --tui` 进入交互式 TUI。

密钥与配置：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `LLM_PROVIDER` | 否 | `deepseek`（默认）或 `seed` |
| `DEEPSEEK_API_KEY` | 使用 DeepSeek 时是 | DeepSeek API 密钥 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |
| `SEED_API_KEY` | 使用 Seed 时是 | 火山方舟 API Key |
| `SEED_BASE_URL` | 否 | 默认 `https://ark.cn-beijing.volces.com/api/v3` |
| `SEED_MODEL` | 使用 Seed 时是 | Ark endpoint ID 或模型名 |
| `TAVILY_API_KEY` | 使用 `web_search` 时是 | Tavily 搜索密钥 |

CLI 会自动读取工作目录下的 `.env`。

## Core 分层

`src/core` 按 DeepSeek Harness Core 的结构分阶段搭建：第一阶段参考或复制
上游模块，复制文件保留来源标记；第二阶段按依赖图和模块文档审查、瘦身。
**没有安装或依赖任何 `@deepseek-ai/dsh-*` 运行包**；Cordis 是独立依赖，
使用 Cordis 不等于使用了 Harness Core。上游路径按 `deepseek-harness`
`dsh-v0.2.2-rc.1` 的目录核对。

| 本项目 | 职责 | 上游路径（参考/复制） |
| --- | --- | --- |
| `src/core/scope` | 作用域标记读取与事件路由；当前为独立库 | `packages/core/scope/src/index.ts` |
| `src/core/session` | `ctx.sessions`：事件溯源会话日志与派生消息历史，已接入闭环 | `packages/core/session/src/*.ts` |
| `src/core/support` | 本地支撑代码（`brand`、`values`）；不是独立 Core 模块 | `packages/util/{brand,values}/src/index.ts` |
| `src/core/agent` | `AgentService` / `ctx.agent`：保存路由并委托 `ctx.agentLoop` | `packages/core/agent/src/index.ts` |
| `src/core/agent-loop` | `ctx.agentLoop`：非流式模型 → 工具 → 结果回写循环，并写 session 事件 | `packages/core/agent-loop/src/agent.ts` |
| `src/core/llm` | `ctx.llm`、协议类型与消息构造；不包含具体 provider | `packages/llm/llm/src/{brand,message,types}.ts` |
| `src/core/system-prompt` | `ctx.systemPrompt`：固定爬虫提示词与渲染 | `packages/core/system-prompt/src/index.ts` |
| `src/core/tools` | `ctx.tools`：工具注册、声明投影和执行 | `packages/core/tools/src/index.ts` |
| `src/plugins/providers` | 具体 LLM provider 插件；DeepSeek、Seed | 自写 OpenAI-compatible 适配器 |
| `src/tools` | 具体工具插件；服务商调用留在工具内部 | 上游具体的工具包，不在 core |
| `src/main.ts` | Cordis 组合根：加载插件并处理 CLI 输入输出 | 上游宿主/入口的组合方式 |

## 目录职责

```text
agent-crawler/
├── .editorconfig                  # 编辑器基础格式约定
├── .env.example                   # 环境变量模板（本地 .env 不纳入 Git）
├── .gitignore                     # 生成目录、密钥和构建产物忽略规则
├── AGENTS.md                      # 项目协作约定
├── README.md                      # 项目说明
├── package.json                   # 脚本和依赖
├── pnpm-lock.yaml                 # pnpm 锁文件
├── pnpm-workspace.yaml            # pnpm 11 设置（允许 esbuild 构建脚本）
├── tsconfig.json                  # 单项目 TypeScript 配置
├── docs/
│   ├── cordis-tutorial.md         # Cordis 案例教程：并发与持续爬取
│   ├── module-dependencies.md     # 模块依赖图：import 与运行时调用关系
│   └── product-requirements.md    # 产品需求与验收边界
├── src/
│   ├── main.ts                    # 启动入口：环境变量、插件组合和模式分发
│   ├── app/
│   │   ├── cli.ts                 # 命令行参数和模式解析
│   │   ├── run.ts                 # 一次性任务与报告输出
│   │   ├── tui.ts                 # pi-tui 交互式聊天
│   │   ├── tui.md                 # TUI 交互设计
│   │   └── tui-style.md           # TUI 视觉风格约束
│   ├── core/
│   │   ├── scope/
│   │   │   ├── index.ts           # 作用域标记读取与事件路由（上游复制）
│   │   │   └── README.md          # scope 模块说明
│   │   ├── session/
│   │   │   ├── index.ts           # ctx.sessions：事件日志与派生历史
│   │   │   ├── types.ts 等         # 上游 session 源码（依赖已本地化）
│   │   │   └── README.md          # session 模块说明
│   │   ├── support/
│   │   │   ├── brand.ts           # 品牌类型辅助（上游复制）
│   │   │   ├── values.ts          # JSON 值与冻结辅助（上游复制）
│   │   │   └── README.md          # support 目录说明
│   │   ├── agent/
│   │   │   ├── index.ts           # Agent 服务：配置与运行入口
│   │   │   └── README.md          # agent 模块说明
│   │   ├── agent-loop/
│   │   │   ├── index.ts           # ctx.agentLoop：模型/工具循环与 session 事件
│   │   │   └── README.md          # agent-loop 模块说明
│   │   ├── llm/
│   │   │   ├── index.ts           # LLM 协议、消息构造与服务汇总
│   │   │   ├── runtime.ts         # ctx.llm：适配器注册与非流式 complete
│   │   │   ├── brand.ts           # LLM 品牌 ID（上游复制）
│   │   │   ├── message.ts         # 消息类型与不可变构造（上游复制+适配）
│   │   │   ├── types.ts           # 内容/结束原因/工具类型（上游复制）
│   │   │   └── README.md          # llm 模块说明
│   │   ├── system-prompt/
│   │   │   ├── index.ts           # ctx.systemPrompt：固定提示词渲染
│   │   │   └── README.md          # system-prompt 模块说明
│   │   └── tools/
│   │       ├── registry.ts        # ctx.tools：注册、schema、执行
│   │       └── README.md          # tools 模块说明
│   ├── plugins/
│   │   └── providers/
│   │       ├── adapter.ts         # Provider 插件契约
│   │       ├── openai-compatible.ts
│   │       ├── deepseek/index.ts  # DeepSeek provider
│   │       └── seed/index.ts      # Seed (Doubao) provider
│   └── tools/
│       ├── read-file.ts           # read_file：工作区内的分段读取
│       ├── README.md              # 具体工具插件说明
│       ├── web-fetch.ts           # web_fetch：HTTP + HTML 转文本
│       └── web-search.ts          # web_search（Tavily）
├── test/
│   ├── agent-loop.test.ts         # mock 适配器验证最小闭环
│   ├── provider.test.ts           # Seed provider 本地响应测试
│   └── web-fetch.test.ts          # web_fetch 的本地与实时测试
├── lib/                           # tsc 生成目录（ignored）
└── node_modules/                  # pnpm 依赖目录（ignored）
```

- `core` 只放循环、模型客户端、提示词和工具注册表，不依赖具体服务商。
- `tools` 中每个能力是一个独立 Cordis 插件，具体服务商的调用留在插件内。
- `main.ts` 只负责组合与命令行交互，不包含业务逻辑。

## 测试

```sh
pnpm test
```

测试位于 `test/`，覆盖：

- `test/agent-loop.test.ts`：用 mock LLM 适配器跑通“模型请求 → 工具调用 →
  工具结果回到模型 → 最终回答”，检查 session 派生历史，并验证对话模式在
  同一 session 中保留上一轮问答；
- `test/provider.test.ts`：通过本地 OpenAI-compatible 响应验证 Seed provider 映射；
- `test/web-fetch.test.ts`：通过本地 HTTP 服务验证 HTML 标题与正文提取；
- 实时访问 `https://www.baidu.com/`，验证标题和正文能被提取；
- 实时访问 `https://www.ncat1.app/`，确认该站点的 `850` 反爬挑战页会被
  `web_fetch` 识别成明确错误，而不是误报为正文。

## 工作流程

1. `src/main.ts` 创建 Cordis `Context`，加载 LLM、DeepSeek/Seed provider、
   system prompt、session、工具注册表、三个工具、agent-loop 和 agent。
2. `ctx.agent.run(topic)` 处理单次主题；不带主题启动时，CLI 用
   `ctx.agent.open()` 进入对话。两者都由 `ctx.agentLoop` 打开 session，
   写入 system 消息。
3. 每次提问写入 user 消息；每轮从 session 日志派生消息，调用
   `ctx.llm.complete`；模型通过 `ctx.tools` 选择工具，工具结果作为
   `tool/result` 事件写回，后续提问仍能看到这些历史。
4. 模型调用 `web_search` 找候选来源，再调用 `web_fetch` 读取相关页面；
   涉及本地资料时调用 `read_file`。单次提问最多 8 轮，之后给出带来源的
   中文结论。
5. CLI 把结论写到标准输出，把工具调用进度写到标准错误；单次运行结束
   detach session，对话模式在 `exit` 或 Ctrl+D 时 detach。

## 当前边界

- 模型请求是非流式的，一次运行最多 8 轮；超时分别为模型 120 秒、
  抓取 20 秒、搜索 30 秒。
- `web_fetch` 只返回可读文本，不处理 PDF、图片和 JavaScript 渲染的页面。
- `read_file` 只读 UTF-8 文本，路径限制在启动时的工作目录内。
- 没有持久化、配置加载器和自动 provider 路由；provider 由 `LLM_PROVIDER` 固定选择，每次运行创建并释放一个新 session。
- `session` 已接入闭环；独立的 `session-projection` 模块和 message projection
  能力已删除，当前只维护消息节点与事件校验。
- `session` 的 `dsh-brand` 和 `dsh-util-values` 由本地 `src/core/support/`
  提供，LLM 协议子集由 `src/core/llm/` 提供。
- `core/llm` 只有非流式 `ctx.llm` 和 provider 注册表；DeepSeek/Seed 适配器在
  `src/plugins/providers`，不含 image/file 块、流式运行时、重试或自动路由。
- 没有接入 BOSS 直聘、抖音、小红书等平台来源，也没有持久化的事件采集和
  关系输出。
