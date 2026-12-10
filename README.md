# Agent Crawler

一个精简的 Cordis 插件式 Agent 工作区。当前阶段打通最小 Agent Core：
用户给出主题，模型选择工具，工具结果回传模型，最后输出中文回答；
每轮消息同时写入 `ctx.sessions` 的事件溯源日志并在内存中派生。也可以进入
交互式对话，在同一个 session 里连续追问。持久化、关系溯源和报告输出尚未
接入。

## 文档

- [Cordis 爬虫教程](docs/cordis-tutorial.md)：教学示例，从第一个插件开始，
  逐步实现有并发上限、能去重、可定时持续抓取并优雅停止的爬虫 Agent；
  教程代码不直接属于当前项目实现。
- [模块依赖图](docs/module-dependencies.md)：各 Core 模块和工具插件的实际
  依赖关系。
- [产品需求](docs/product-requirements.md)：第一版主题驱动研究的产品行为
  和验收边界。
- [Web Search 设计](docs/websearch.md)：DeepSeek/Tavily/Serper 后端、插件结构
  和质量自适应选择。
- [Web Fetch 设计](docs/web-fetch.md)：DeepSeek Fetch、Tavily Extract、
  Serper Scrape 与直接 HTTP 后端，单页/批量抓取、分页提示和 fallback。
- [Tavily 后端](docs/tavily.md)：Tavily Search 与 Extract 的请求、响应映射和
  错误分类。
- [Serper 后端](docs/serper.md)：Serper Search 与 Scrape 的请求、响应映射和
  可选启用方式。
- [Harness Bench 接入](docs/bench.md)：评测平台的调用协议、输出格式、
- [Token 与耗时优化](docs/token-optimization.md)：上下文滑动折叠、多模态降采样与去重、快速抓取链和单题诊断日志设计。
  轨迹规范和已知问题。
- [模型协议适配](docs/protocols.md)：Chat Completions、Responses API 和 Gemini
  的字段对照与适配器结构。
- [图片附件设计](docs/attachment.md)：附件 seam、内容寻址存储、准入校验和
  `read_image` 工具；会话只存引用不存字节。
- [Tool Memory 设计](docs/tool-memory.md)：通用工具经验沉淀插件、文件格式、
  有效率算法和 `web_search` 的接入方式。
- [Preset 与插件管理](docs/preset.md)：preset 为什么不认识具体工具，以及
  Cordis fiber、插件挂载/卸载和代际管理机制。

## 快速开始

```sh
pnpm install
cp .env.example .env     # 填入密钥
pnpm build
npm link                 # 首次执行，注册全局 crawler 命令
crawler                  # 在项目目录直接启动 TUI
crawler "Cordis 的插件模型"   # 单次主题
```

一次性任务可加 `--out` 保存报告：

```sh
crawler "主题" --out data/runs/topic/report.md
```

`crawler` 运行编译后的 `lib/main.js`，修改源码后需要重新 `pnpm build`。
开发时用 `pnpm dev "<主题>"`（先编译，再用 tsx 直接运行源码）；不带主题
时 `pnpm dev --tui` 进入交互式 TUI。

密钥与配置：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `LLM_PROVIDER` | 否 | `deepseek`（默认）、`seed`、`openai-responses` 或 `gemini` |
| `DEEPSEEK_API_KEY` | 标准 preset 下是 | DeepSeek API 密钥；用于 LLM、搜索和 `web_fetch` 主后端 |
| `DEEPSEEK_BASE_URL` | 否 | 默认 `https://api.deepseek.com` |
| `DEEPSEEK_MODEL` | 否 | 默认 `deepseek-flash` |
| `SEED_API_KEY` | 使用 Seed 时是 | 火山方舟 API Key |
| `SEED_BASE_URL` | 否 | 默认 `https://ark.cn-beijing.volces.com/api/v3` |
| `SEED_MODEL` | 使用 Seed 时是 | Ark endpoint ID 或模型名 |
| `OPENAI_API_KEY` | 使用 Responses 时是 | OpenAI Responses API 密钥 |
| `OPENAI_BASE_URL` | 否 | 默认 `https://api.openai.com/v1` |
| `OPENAI_MODEL` | 使用 Responses 时是 | 模型 id，如 `gpt-4.1` |
| `GEMINI_API_KEY` | 使用 Gemini 时是 | Google AI 密钥 |
| `GEMINI_BASE_URL` | 否 | 默认 `https://generativelanguage.googleapis.com` |
| `GEMINI_MODEL` | 使用 Gemini 时是 | 模型 id，如 `gemini-2.5-flash` |
| `PRESET_FILE` | 否 | 默认 `src/core/preset/standard.yml` |
| `TAVILY_API_KEY` | 标准 preset 下是 | Tavily Search 与 Extract 密钥 |
| `TAVILY_BASE_URL` | 否 | 默认 `https://api.tavily.com` |
| `SERPER_API_KEY` | 否 | 配置后启用 Serper Search 与 Scrape；缺失时警告并跳过 |
| `SERPER_BASE_URL` | 否 | 默认 `https://google.serper.dev` |
| `SERPER_SCRAPE_BASE_URL` | 否 | 默认 `https://scrape.serper.dev` |
| `FIRECRAWL_API_KEY` | 否 | Firecrawl Scrape 密钥；缺失时走 Keyless（按 IP 限次） |
| `FIRECRAWL_BASE_URL` | 否 | 默认 `https://api.firecrawl.dev` |

图片附件存放在 `.agent-crawler/attachments/`（内容寻址，不进 Git）。

`web_search` 是否加载、注册哪些搜索后端以及初始优先级，由
[src/core/preset/standard.yml](src/core/preset/standard.yml) 声明。当前标准 preset
注册 DeepSeek、Tavily 和 Serper；`auto` 模式按最近一次检索质量动态排序，
DeepSeek 和 Tavily 是初始前两名，质量不足或调用失败时继续尝试下一个 provider。
Serper 缺少密钥时只警告并跳过，不影响启动。模型也可在单次 `web_search` 调用
中显式指定 provider，显式选择会跳过质量排序。修改 preset 后需要重启 TUI；
运行中的会话不会重新读取工具列表。

`web_fetch` 同样由 preset 组合：当前按 Tavily Extract → Firecrawl Scrape →
DeepSeek Fetch → 直接 HTTP → Serper Scrape 的顺序尝试。可重试错误或正文不足
800 字符时前进到下一个后端。Tavily 实测成功率最高、正文最全；Firecrawl 能
处理 JS 渲染页（无密钥时走 Keyless）；DeepSeek 最快但抓不到 JS 站。
挂载 `tool-memory` 后，链顺序会按站点类别的历史成功率调整，分数接近时优先快的。
DeepSeek Fetch 与 DeepSeek Search 共用
`DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL`；Tavily Extract 复用
`TAVILY_API_KEY`，Serper Scrape 复用 `SERPER_API_KEY`，Firecrawl 使用
`FIRECRAWL_API_KEY`（可选）。模型可在单次调用中
指定 `provider: http`、`tavily`、`serper` 或 `deepseek`；显式选择会跳过
fallback。

CLI 会自动读取工作目录下的 `.env`。

TUI 里用 `/image <path>` 把本地图片加入下一条消息，可以直接让模型看图：

```text
/image data/photo.png
这张图里是什么？
```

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
| `src/core/preset` | `ctx.presets`：按 YAML 声明挂载/卸载插件，不识别具体工具 | `packages/preset/agent-preset-registry` |
| `src/plugins/providers` | 具体 LLM provider 插件；DeepSeek、Seed | 自写 OpenAI-compatible 适配器 |
| `src/plugins/websearch` | 搜索能力 seam、DeepSeek/Tavily/Serper provider 和 `web_search` 工具 | 参考 DeepSeek Search、Tavily 与 Serper API |
| `src/plugins/attachment` | 图片附件 seam、sharp 规范化、内容寻址本地存储 | 参考 DeepSeek attachment |
| `src/plugins/web-fetch` | 抓取能力 seam、DeepSeek Fetch/Tavily Extract/Serper Scrape/HTTP provider 和 `web_fetch`/`web_fetch_many` 工具 | 参考 DeepSeek、Tavily、Serper API |
| `src/tools` | 其余简单工具插件（`read_file`、`read_image`）；服务商调用留在插件内部 | 上游具体的工具包，不在 core |
| `src/main.ts` | 宿主组合根：加载 Core 服务、mount preset、分发 CLI/TUI | 上游宿主/入口的组合方式 |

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
│   ├── preset.md                  # Preset、YAML 与插件生命周期
│   ├── product-requirements.md    # 产品需求与验收边界
│   ├── tavily.md                  # Tavily Search / Extract
│   ├── serper.md                  # Serper Search / Scrape
│   ├── tool-memory.md             # 通用工具经验沉淀插件
│   ├── tui.md                     # TUI 交互设计
│   ├── tui-style.md               # TUI 视觉风格约束
│   ├── web-fetch.md               # web_fetch 能力设计
│   └── websearch.md               # web_search 能力设计
├── src/
│   ├── main.ts                    # 启动入口：宿主服务、preset、模式分发
│   ├── app/
│   │   ├── cli.ts                 # 命令行参数和模式解析
│   │   ├── preset-loader.ts       # YAML → PresetDefinition
│   │   ├── preset-resolver.ts     # resolver key → 插件模块
│   │   ├── run.ts                 # 一次性任务与报告输出
│   │   └── tui.ts                 # pi-tui 交互式聊天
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
│   │   ├── tools/
│   │   │   ├── registry.ts        # ctx.tools：注册、schema、执行
│   │   │   └── README.md          # tools 模块说明
│   │   └── preset/
│   │       ├── standard.yml       # 标准插件组合声明
│   │       ├── types.ts           # PluginRef / PresetDefinition
│   │       ├── registry.ts        # ctx.presets：mount / unmount
│   │       ├── index.ts           # preset 模块导出
│   │       └── README.md          # preset 模块说明
│   ├── plugins/
│   │   ├── providers/
│   │   │   ├── adapter.ts         # Provider 插件契约
│   │   │   ├── openai-compatible.ts
│   │   │   ├── deepseek/index.ts  # DeepSeek provider
│   │   │   └── seed/index.ts      # Seed (Doubao) provider
│   │   ├── websearch/
│   │   │   ├── README.md          # websearch 插件说明
│   │   │   ├── service.ts         # ctx.webSearch：provider 注册与质量排序
│   │   │   ├── tool.ts            # 注册 web_search
│   │   │   ├── types.ts           # SearchBackend / SearchError 等接口
│   │   │   └── backends/
│   │   │       ├── deepseek.ts    # DeepSeek Search provider
│   │   │       ├── tavily.ts      # Tavily Search provider
│   │   │       └── serper.ts      # Serper Search provider
│   │   └── web-fetch/
│   │       ├── README.md          # web-fetch 插件说明
│   │       ├── service.ts         # ctx.webFetch：provider 注册与选择
│   │       ├── tool.ts            # 注册 web_fetch / web_fetch_many
│   │       ├── types.ts           # FetchBackend / FetchError 等接口
│   │       ├── fallback.ts        # 可重试错误时切换后端
│   │       ├── http.ts            # 通用直连 HTTP 抓取 provider
│   │       └── backends/
│   │           ├── deepseek.ts    # DeepSeek Fetch provider
│   │           ├── tavily.ts      # Tavily Extract provider
│   │           └── serper.ts      # Serper Scrape provider
│   └── tools/
│       ├── read-file.ts           # read_file：工作区内的分段读取
│       ├── read-image.ts          # read_image：本地图片或 URL → 附件引用
│       └── README.md              # 具体工具插件说明
├── test/
│   ├── agent-loop.test.ts         # mock 适配器验证最小闭环
│   ├── preset.test.ts             # YAML preset 与 mount/unmount
│   ├── provider.test.ts           # Seed provider 本地响应测试
│   ├── websearch.test.ts          # 搜索 provider、质量排序与工具测试
│   └── web-fetch.test.ts          # web_fetch / web_fetch_many 的本地测试
├── lib/                           # tsc 生成目录（ignored）
└── node_modules/                  # pnpm 依赖目录（ignored）
```

- `core` 只放循环、模型客户端、提示词、工具注册表和通用 preset registry，
  不依赖具体服务商或工具名。
- `src/core/preset/standard.yml` 只声明插件组合；插件实现位于
  `src/plugins` 和 `src/tools`。
- `src/plugins` 和 `src/tools` 中每个能力是一个独立 Cordis 插件，具体服务商的
  调用留在插件内。
- `main.ts` 只负责宿主服务、preset 加载和命令行交互，不包含业务逻辑。

## 测试

```sh
pnpm test
```

测试位于 `test/`，覆盖：

- `test/agent-loop.test.ts`：用 mock LLM 适配器跑通“模型请求 → 工具调用 →
  工具结果回到模型 → 最终回答”，检查 session 派生历史，并验证对话模式在
  同一 session 中保留上一轮问答；
- `test/preset.test.ts`：验证 YAML preset 解析，以及 mount/unmount 对工具注册的影响；
- `test/provider.test.ts`：通过本地 OpenAI-compatible 响应验证 Seed provider 映射；
- `test/websearch.test.ts`：通过本地 HTTP 服务验证 DeepSeek/Tavily/Serper 请求、
  结果映射、显式 provider、按历史质量切换 provider，以及统计文件的学习和
  重复查询降权；
- `test/web-fetch.test.ts`：通过本地 HTTP 服务验证 DeepSeek Fetch、Tavily
  Extract、Serper Scrape 请求/响应、可重试错误的 fallback、显式 provider 选择、
  HTML 标题/正文/分页链接提取、`web_fetch_many` 批量过滤与逐 URL 错误、反爬
  挑战页识别和 URL 校验。

## 工作流程

1. `src/main.ts` 创建 Cordis `Context`，加载 LLM、DeepSeek/Seed provider、
   system prompt、session、工具注册表、agent-loop 和 agent。
2. `main.ts` 读取 [src/core/preset/standard.yml](src/core/preset/standard.yml)，通过
   `ctx.presets` 挂载 `web_search`、`web_fetch`、`web_fetch_many`、`read_file`、`read_image`
   等工具插件。
3. `ctx.agent.run(topic)` 处理单次主题；不带主题启动时，CLI 用
   `ctx.agent.open()` 进入对话。两者都由 `ctx.agentLoop` 打开 session，
   写入 system 消息。
4. 每次提问写入 user 消息；每轮从 session 日志派生消息，调用
   `ctx.llm.complete`；模型通过 `ctx.tools` 选择工具，工具结果作为
   `tool/result` 事件写回，后续提问仍能看到这些历史。
5. 模型调用 `web_search` 找候选来源，再调用 `web_fetch` 读取相关页面；
   分页列表用 `web_fetch_many` 一次抓取多页，可用 `filter` 只保留目标行；
   涉及本地资料时调用 `read_file`。单次提问最多 24 轮，之后给出带来源的
   中文结论。
6. CLI 把结论写到标准输出，把工具调用进度写到标准错误；单次运行结束
   detach session，对话模式在 `exit` 或 Ctrl+D 时 detach。

## 当前边界

- 模型请求是非流式的，一次运行最多 24 轮；超时分别为模型 120 秒、
  DeepSeek Fetch 30 秒、直接 HTTP 抓取 20 秒、搜索 30 秒。
- `web_fetch` 的 DeepSeek 后端返回 Markdown，HTTP 后端返回去掉标签的纯文本
  和分页链接；不承诺处理 PDF、图片或需要 JavaScript 渲染的页面。
- `web_fetch` 可显式指定 `provider`（`http` 或 `deepseek`）；显式选择不触发
  fallback。`web_fetch_many` 单次最多 10 个 URL，按顺序抓取，单个 URL 失败
  不会中断整批。
- `read_file` 只读 UTF-8 文本，路径限制在启动时的工作目录内。
- 没有 session 持久化和自动 LLM provider 路由；LLM provider 由
  `LLM_PROVIDER` 固定选择，每次运行创建并释放一个新 session。`tool-memory`
  是唯一的跨会话持久化，且只记录计数。YAML preset 只支持启动时组合插件，
  不做运行时热切换。
- 搜索工具和 provider 由 preset YAML 组合；当前标准 preset 注册 DeepSeek、
  Tavily 和 Serper。`auto` 按每个 provider 的近期结果质量排序，初始首选
  DeepSeek、次选 Tavily；质量不足或调用失败时继续尝试下一个，显式 `provider`
  则跳过排序。默认 `strategy: parallel`，`auto` 会并发调用三家并合并去重；
  单次调用可用 `strategy: "cascade"` 退回逐个尝试。跨会话经验由
  `tool-memory` 插件承担：调用次数、有效次数、重复
  查询次数和失败次数按查询类别写入项目 `.agent-crawler/tool-memory.json`，
  下次启动按类别有效率调整顺序；类别可用 `web_search` 的 `category` 参数指定。
  详见 [docs/tool-memory.md](docs/tool-memory.md)。
- `web_fetch` 的 provider 同样由 preset 组合；当前使用 DeepSeek Fetch 主抓取、
  直接 HTTP fallback，Tavily Extract 和 Serper Scrape 可按需显式选择。需要
  分页链接或保留年份等 HTML 文本时选 `http`。Serper 缺少密钥时搜索和抓取
  provider 都会警告并跳过。
- `web_fetch_many` 复用同一组 provider，只负责批量循环、逐 URL 错误隔离和
  可选的按行过滤；它不自动跟随分页，也不做队列、去重或调度。分页由模型
  读取 `Next page` / `Last page` 后自行组织下一批 URL。
- preset 在启动时挂载；修改 YAML 后需要重启 TUI，运行中的会话不会重新读取
  工具列表。
- `session` 已接入闭环；独立的 `session-projection` 模块和 message projection
  能力已删除，当前只维护消息节点与事件校验。
- `session` 的 `dsh-brand` 和 `dsh-util-values` 由本地 `src/core/support/`
  提供，LLM 协议子集由 `src/core/llm/` 提供。
- `core/llm` 只有非流式 `ctx.llm` 和 provider 注册表；DeepSeek/Seed 适配器在
  `src/plugins/providers`，不含 image/file 块、流式运行时、重试或自动路由。
- 没有接入 BOSS 直聘、抖音、小红书等平台来源，也没有持久化的事件采集和
  关系输出。
