# Agent Crawler

一个精简的 Cordis 插件式 Agent 工作区。当前阶段打通最小 Agent Core：
用户给出主题，DeepSeek 选择工具，工具结果回传模型，最后输出中文回答；
每轮消息同时写入 `ctx.sessions` 的事件溯源日志并在内存中派生。持久化、
关系溯源和报告输出尚未接入。

## 文档

- [Cordis 爬虫教程](docs/cordis-tutorial.md)：从第一个插件开始，逐步实现
  有并发上限、能去重、可定时持续抓取并优雅停止的爬虫 Agent。
- [模块依赖图](docs/module-dependencies.md)：各 Core 模块和工具插件的实际
  依赖关系。

## 快速开始

```sh
pnpm install
cp .env.example .env     # 填入密钥
pnpm build
pnpm crawler "Cordis 的插件模型"
```

开发时用 `pnpm dev "<主题>"`（先编译，再用 tsx 直接运行源码）。

密钥与配置：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是 | DeepSeek API 密钥 |
| `TAVILY_API_KEY` | 使用 `web_search` 时是 | Tavily 搜索密钥 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |

CLI 会自动读取工作目录下的 `.env`。

## Core 分层

`src/core` 按 DeepSeek Harness Core 的结构分阶段搭建：第一阶段参考或复制
上游模块，复制文件保留来源标记；第二阶段按依赖图和模块文档审查、瘦身。
**没有安装或依赖任何 `@deepseek-ai/dsh-*` 运行包**；Cordis 是独立依赖，
使用 Cordis 不等于使用了 Harness Core。上游路径按 `deepseek-harness`
`dsh-v0.2.2-rc.1` 的目录核对。

| 本项目 | 职责 | 上游路径（参考/复制） |
| --- | --- | --- |
| `src/core/scope` | 作用域注册、事件路由与分层存储；当前为独立库 | `packages/core/scope/src/{index,store}.ts` |
| `src/core/session` | `ctx.sessions`：事件溯源会话日志与派生消息历史，已接入闭环 | `packages/core/session/src/*.ts` |
| `src/core/session-projection` | `ctx.sessionProjections`：已搭建，未接入 | `packages/session/session-projection/src/{index,types}.ts` |
| `src/core/session-persistence` | `ctx.sessionPersistence`：抽象接口，未接入后端 | `packages/session/session-persistence/src/{index,handle,storage-contract,errors,revision}.ts` |
| `src/core/support` | 本地支撑代码（`brand`、`values`、`typert-protocol`）；不是独立 Core 模块 | `packages/util/{brand,values}/src/index.ts`、`packages/typert/protocol/src/types.ts` |
| `src/core/agent` | `AgentService` / `ctx.agent`：保存路由并委托 `ctx.agentLoop` | `packages/core/agent/src/index.ts` |
| `src/core/agent-loop` | `ctx.agentLoop`：非流式模型 → 工具 → 结果回写循环，并写 session 事件 | `packages/core/agent-loop/src/agent.ts` |
| `src/core/llm` | `ctx.llm`、协议类型与消息构造；`deepseek.ts` 是自写非流式适配器插件 | `packages/llm/llm/src/{brand,message,types,call-config,assistant-stream}.ts`；适配器为自写 |
| `src/core/system-prompt` | `ctx.systemPrompt`：有序文本段注册与渲染，默认爬虫提示词 | `packages/core/system-prompt/src/index.ts` |
| `src/core/tools` | `ctx.tools`：工具注册、声明投影和执行 | `packages/core/tools/src/index.ts` |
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
│   └── module-dependencies.md     # 模块依赖图：import 与运行时调用关系
├── src/
│   ├── main.ts                    # 启动入口：环境变量、插件组合、运行主题
│   ├── core/
│   │   ├── scope/
│   │   │   ├── index.ts           # 作用域注册与事件路由（上游复制）
│   │   │   ├── store.ts           # 分层存储与 effect 所有权（上游复制）
│   │   │   └── README.md          # scope 模块说明
│   │   ├── session/
│   │   │   ├── index.ts           # ctx.sessions：事件日志与派生历史
│   │   │   ├── types.ts 等         # 上游 session 源码（依赖已本地化）
│   │   │   └── README.md          # session 模块说明
│   │   ├── session-projection/
│   │   │   ├── index.ts           # ctx.sessionProjections：projection 注册与驱动
│   │   │   ├── types.ts           # projection 类型表与 view 类型辅助
│   │   │   └── README.md          # session-projection 模块说明
│   │   ├── session-persistence/
│   │   │   ├── index.ts           # ctx.sessionPersistence：持久化抽象服务
│   │   │   ├── handle.ts          # SessionHandle 读写接口
│   │   │   ├── storage-contract.ts# 后端共享的存储校验
│   │   │   ├── errors.ts          # 持久化错误类型
│   │   │   ├── revision.ts        # revision 品牌类型
│   │   │   └── README.md          # session-persistence 模块说明
│   │   ├── support/
│   │   │   ├── brand.ts           # 品牌类型辅助（上游复制）
│   │   │   ├── values.ts          # JSON 值与冻结辅助（上游复制）
│   │   │   ├── typert-protocol.ts # Typert 类型与 Context 增强（上游复制）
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
│   │   │   ├── types.ts           # 内容/流块/工具类型（上游复制）
│   │   │   ├── call-config.ts     # 调用配置与比较（上游复制）
│   │   │   ├── assistant-stream.ts# AssistantStreamRecord 类型（上游复制）
│   │   │   ├── deepseek.ts        # DeepSeek 适配器插件（自写）
│   │   │   └── README.md          # llm 模块说明
│   │   ├── system-prompt/
│   │   │   ├── index.ts           # ctx.systemPrompt：文本段注册与渲染
│   │   │   └── README.md          # system-prompt 模块说明
│   │   └── tools/
│   │       ├── registry.ts        # ctx.tools：注册、schema、执行
│   │       └── README.md          # tools 模块说明
│   └── tools/
│       ├── read-file.ts           # read_file：工作区内的分段读取
│       ├── README.md              # 具体工具插件说明
│       ├── web-fetch.ts           # web_fetch：HTTP + HTML 转文本
│       └── web-search.ts          # web_search（Tavily）
├── test/
│   ├── agent-loop.test.ts         # mock 适配器验证最小闭环
│   ├── baidu.html                 # 实测抓取的百度 HTML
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
  工具结果回到模型 → 最终回答”，并检查 session 派生历史；
- `test/web-fetch.test.ts`：通过本地 HTTP 服务验证 HTML 标题与正文提取；
- 实时访问 `https://www.baidu.com/`，验证标题和正文能被提取；
- 实时访问 `https://www.ncat1.app/`，确认该站点的 `850` 反爬挑战页会被
  `web_fetch` 识别成明确错误，而不是误报为正文。

## 工作流程

1. `src/main.ts` 创建 Cordis `Context`，加载 LLM、DeepSeek 适配器、
   system prompt、session、工具注册表、三个工具、agent-loop 和 agent。
2. `ctx.agent.run(topic)` 把主题交给 `ctx.agentLoop`；loop 创建 session，
   写入 system/user 消息和初始 request header。
3. 每轮从 session 日志派生消息，调用 `ctx.llm.complete`；模型通过
   `ctx.tools` 选择工具，工具结果作为 `tool/result` 事件写回。
4. 模型调用 `web_search` 找候选来源，再调用 `web_fetch` 读取相关页面；
   涉及本地资料时调用 `read_file`。最多 8 轮，之后给出带来源的中文结论。
5. CLI 把结论写到标准输出，把工具调用进度写到标准错误；运行结束 detach
   session，事件日志随内存释放。

## 当前边界

- 模型请求是非流式的，一次运行最多 8 轮；超时分别为模型 120 秒、
  抓取 20 秒、搜索 30 秒。
- `web_fetch` 只返回可读文本，不处理 PDF、图片和 JavaScript 渲染的页面。
- `read_file` 只读 UTF-8 文本，路径限制在启动时的工作目录内。
- 没有持久化、配置加载器和多模型路由；每次运行创建并释放一个新 session。
- `session` 已接入闭环；`session-projection` 和 `session-persistence` 已按
  上游搭建但未接线，后者没有 JSONL 后端。
- `session` 的 `dsh-brand`、`dsh-util-values`、`dsh-typert-protocol` 由本地
  `src/core/support/` 提供，LLM 协议子集由 `src/core/llm/` 提供；
  `ctx.typert` 不存在时 session 的 typert 注册回调不运行。
- `core/llm` 只有非流式 `ctx.llm` 和固定 `deepseek` 适配器；不含 image/file
  块、流式运行时、重试、路由和能力发现。
- 没有接入 BOSS 直聘、抖音、小红书等平台来源，也没有持久化的事件采集和
  关系输出。
