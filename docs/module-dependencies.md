# 模块依赖图

按当前代码的 `import`、Cordis 服务注入和调用关系整理。`src/core`
参考 DeepSeek 的结构搭建，复制文件保留来源标记，但不安装
`@deepseek-ai/dsh-*` 运行包。

## 先看整体

整个项目分四层，上层只依赖下层：

```text
┌─────────────────────────────────────────────────────┐
│ app       main.ts / cli / tui / run / preset-loader │
└─────────────────────────────────────────────────────┘
                          │
┌─────────────────────────────────────────────────────┐
│ plugins   providers / websearch / web-fetch /        │
│           tool-memory / tools                        │
└─────────────────────────────────────────────────────┘
                          │
┌─────────────────────────────────────────────────────┐
│ core      llm / sessions / tools / agent-loop /      │
│           agent / system-prompt / preset / scope     │
└─────────────────────────────────────────────────────┘
                          │
┌─────────────────────────────────────────────────────┐
│ support   brand / values（纯类型和工具函数）          │
└─────────────────────────────────────────────────────┘
```

几条硬规则：

- `app` 只组合，不实现能力；
- `plugins` 通过 `ctx.*` 服务注册能力，不直接互相 import；
- `core` 不 import 任何插件；
- `support` 不 import 任何本项目模块。

下面的章节是细节，先看整体再对照。

## 插件组合

`src/main.ts` 是唯一组合根，按下面的顺序加载：

```text
LlmService          → ctx.llm
llm-deepseek        → 向 ctx.llm 注册 DeepSeek 适配器
llm-seed            → 向 ctx.llm 注册 Seed (Doubao) 适配器
SystemPrompt        → ctx.systemPrompt
SessionStore        → ctx.sessions
ToolRegistry        → ctx.tools
AgentLoop           → ctx.agentLoop（注入 llm/tools/systemPrompt/sessions）
AgentService        → ctx.agent（注入 agentLoop）
PresetRegistry      → ctx.presets
src/core/preset/standard.yml → 声明插件组合
  tool-memory        → ctx.toolMemory
  web-search-service → ctx.webSearch
  web-search-tavily  → 向 ctx.webSearch 注册 Tavily provider
  web-search-deepseek→ 向 ctx.webSearch 注册 DeepSeek provider
  web-search-serper  → 向 ctx.webSearch 注册可选 Serper provider
  web-fetch-service  → ctx.webFetch
  web-fetch-deepseek → 向 ctx.webFetch 注册 DeepSeek Fetch provider
  web-fetch-tavily   → 向 ctx.webFetch 注册 Tavily Extract provider
  web-fetch-serper   → 向 ctx.webFetch 注册可选 Serper Scrape provider
  web-fetch-http     → 向 ctx.webFetch 注册直接 HTTP provider
  tool-web-search    → 向 ctx.tools 注册 web_search
  tool-web-fetch     → 向 ctx.tools 注册 web_fetch / web_fetch_many
  tool-read-file     → 向 ctx.tools 注册 read_file
```

`main.ts` 不直接 import 具体工具、搜索或抓取插件，preset resolver 负责把
YAML 里的名字映射成模块。

`static inject` 让 Cordis 等依赖就绪后再构造服务。`main.ts` 的加载顺序也按
依赖从低到高排列，方便阅读。

## import 关系

```text
src/main.ts
├── src/core/llm/index.ts
├── src/plugins/providers/deepseek/index.ts
├── src/plugins/providers/seed/index.ts
├── src/core/system-prompt/index.ts
├── src/core/session/index.ts
├── src/core/tools/registry.ts
├── src/core/agent-loop/index.ts
├── src/core/agent/index.ts
├── src/core/preset/index.ts
├── src/app/preset-loader.ts
└── src/app/preset-resolver.ts

src/app/preset-loader.ts
├── yaml
└── src/core/preset/index.ts             （类型）

src/app/preset-resolver.ts
├── @deepseek-ai/cordis                  （Plugin 类型）
├── src/plugins/websearch/service.ts
├── src/plugins/websearch/tool.ts
├── src/plugins/websearch/backends/{deepseek,tavily,serper}.ts
├── src/plugins/web-fetch/service.ts
├── src/plugins/web-fetch/tool.ts
├── src/plugins/web-fetch/backends/{deepseek,tavily,serper}.ts
├── src/plugins/web-fetch/http.ts
└── src/tools/read-file.ts

src/core/agent/index.ts
├── @deepseek-ai/cordis
└── [type] src/core/agent-loop/index.ts   （RunOptions + Context 增强）

src/core/agent-loop/index.ts
├── @deepseek-ai/cordis
├── src/core/llm/index.ts                 （消息构造与类型）
└── [type] src/core/session/index.ts,
          src/core/system-prompt/index.ts,
          src/core/tools/registry.ts      （Context 增强）

src/core/llm/index.ts
└── ./brand.ts, ./message.ts, ./runtime.ts, ./types.ts

src/core/llm/runtime.ts
├── @deepseek-ai/cordis
├── ./message.ts
└── ./types.ts                            （类型）

src/plugins/providers/adapter.ts
└── src/core/llm/runtime.ts              （LlmAdapter 等类型）

src/plugins/providers/openai-compatible.ts
├── src/core/llm/brand.ts
├── src/core/llm/message.ts              （Message 类型）
├── src/core/llm/types.ts                （内容块、Token、工具类型）
└── ./adapter.ts                         （LlmAdapter 等类型）

src/plugins/providers/{deepseek,seed}/index.ts
├── @deepseek-ai/cordis                  （Context 类型）
└── ../openai-compatible.ts              （共享非流式实现）

src/plugins/websearch/service.ts
├── @deepseek-ai/cordis                  （Service / Context 类型）
├── ./types.ts                           （SearchBackend / SearchError）
└── [type] src/plugins/tool-memory/index.ts  （可选经验服务）

src/plugins/tool-memory/service.ts
├── @deepseek-ai/cordis                  （Service / Context 类型）
└── ./file.ts, ./types.ts

src/plugins/tool-memory/file.ts
└── node:fs/promises, node:path, node:process

src/plugins/websearch/tool.ts
├── @deepseek-ai/cordis                  （Context 类型）
└── ./types.ts                           （SearchResult 类型）

src/plugins/websearch/backends/deepseek.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （/v1/tools/search）

src/plugins/websearch/backends/tavily.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （/search）

src/plugins/websearch/backends/serper.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （/search）

src/plugins/web-fetch/service.ts
├── @deepseek-ai/cordis                  （Service / Context 类型）
├── ./fallback.ts
├── ./types.ts                           （FetchBackend / FetchError）
└── [type] src/plugins/tool-memory/index.ts  （可选经验服务）

src/plugins/web-fetch/tool.ts
└── @deepseek-ai/cordis                  （Context 类型）

src/plugins/web-fetch/backends/deepseek.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （/v1/tools/fetch）

src/plugins/web-fetch/backends/tavily.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （/extract）

src/plugins/web-fetch/backends/serper.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （scrape endpoint）

src/plugins/web-fetch/http.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./types.ts
└── fetch                                （目标页面）

src/plugins/web-fetch/fallback.ts
└── ./types.ts                           （FetchBackend / FetchError）

src/core/preset/registry.ts
├── @deepseek-ai/cordis                  （Service / Fiber）
└── ./types.ts

src/core/preset/types.ts
└── @deepseek-ai/cordis                  （Fiber / Plugin 类型）

src/core/llm/message.ts
├── node:crypto
├── src/core/support/brand.ts
├── src/core/support/values.ts
├── ./brand.ts                           （类型）
└── ./types.ts                           （类型）

src/core/llm/brand.ts
└── src/core/support/brand.ts

src/core/tools/registry.ts
├── @deepseek-ai/cordis
└── [type] src/core/llm/index.ts

src/core/system-prompt/index.ts
└── @deepseek-ai/cordis

src/core/session/index.ts
├── @deepseek-ai/cordis
├── src/core/scope/index.ts
├── src/core/support/{brand,values}.ts
├── ./types.ts, ./surface.ts
└── src/core/llm/index.ts

src/core/session/{types,surface}.ts
└── src/core/support/*、src/core/llm/index.ts、同目录类型文件

src/core/scope/index.ts      → @deepseek-ai/cordis
src/core/support/brand.ts    → 无 import
src/core/support/values.ts   → 无 import
```

`src/plugins/websearch`、`src/plugins/web-fetch` 和 `src/tools/*` 不 import
任何 `src/core` 工具实现；它们只 import Cordis 的 `Context` 和自身后端/Node
模块，通过 `ctx.tools` 登记工具。

## 运行时调用

一次 `crawler "主题"` 的执行顺序：

```text
1. main.ts 创建 Context，加载宿主服务
2. 读取 standard.yml，挂载插件
3. ctx.agent.run(topic)
      │
      ▼
   AgentService.run()
      │
      ▼
   ctx.agentLoop.run(question)
      ├─ ctx.systemPrompt.render()
      ├─ ctx.tools.schemas()
      ├─ ctx.sessions.prepare / enter / announce
      ├─ 写 system 和 user 消息
      ├─ ctx.llm.complete()
      │     └─ 选中 provider 的 adapter → fetch(/chat/completions)
      ├─ 写 assistant 消息
      ├─ ctx.tools.execute(name, args)
      │     └─ 具体工具执行
      ├─ 写 tool/call 和 tool/result
      └─ 没有工具调用时返回最终文本
4. 释放 session
```

启动时各插件注册自己的服务：

```text
providers/*/index.ts       → ctx.llm.registerAdapter(...)
websearch/backends/*.ts    → ctx.webSearch.register(...)
websearch/tool.ts          → ctx.tools.register(web_search)
web-fetch/backends/*.ts    → ctx.webFetch.register(...)
web-fetch/http.ts          → ctx.webFetch.register(http)
web-fetch/tool.ts          → ctx.tools.register(web_fetch / web_fetch_many)
tools/read-file.ts         → ctx.tools.register(read_file)
tool-memory/service.ts     → ctx.toolMemory
```

`apply()` 里的注册都包在 `ctx.effect` 中，卸载时自动撤销。

## 未接入的模块

- `src/core/scope`：被 session import，不注册 `ctx.*` 服务。
- `src/core/support`：被 session 和 llm 使用，不注册服务。

## 结论

- `ctx.agent` 只依赖 `ctx.agentLoop`；循环能力通过 Cordis 服务组合，不
  在 agent 或 main 中内联。
- `ctx.agentLoop` 同时依赖 LLM、工具、提示词和 session 四个服务；它不
  import 具体工具、具体 provider 客户端或 agent。
- `ctx.llm` 只认 provider-neutral 消息和 `LlmAdapter`；DeepSeek/Seed wire
  格式留在 provider 插件内。
- `ctx.tools` 不 import 具体工具或服务商；工具通过插件注册。
- `websearch` 通过 `SearchBackend` 组合 DeepSeek、Tavily、Serper，并按历史
  结果质量排序；`tool-memory` 插件把各工具的调用经验写到项目
  `.agent-crawler/tool-memory.json`，`web_search` 排序时优先使用历史学习分数。
  `core/preset` 和工具层不感知具体搜索服务商。
- `webfetch` 通过 `FetchBackend` 组合 DeepSeek Fetch、Tavily Extract、Serper
  Scrape、直接 HTTP 和 fallback；挂载 tool-memory 时按站点类别调整链顺序；工具层提供单页 `web_fetch` 和批量
  `web_fetch_many`，`core/preset` 和工具层不感知具体抓取服务商。
- `ctx.systemPrompt` 是叶子服务，不 import 其他本项目模块。
- `src/main.ts` 是宿主组合根；具体能力插件由 `src/core/preset/standard.yml` 和
  `src/app/preset-resolver.ts` 决定，`main.ts` 不再直接 import 它们。
- session 已进入最小闭环；独立的 `session-projection` 模块和 message
  projection 能力已删除；持久化尚未实现。
