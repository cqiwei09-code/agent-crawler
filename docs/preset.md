# Preset 与插件管理机制

> 状态：已实现。
>
> Preset 是一份插件组合声明，不是工具实现。它不知道 `web_search`、
> Tavily 或 DeepSeek 的存在，只知道要加载哪些插件。

## 1. 一句话结论

Preset 只管理“插件”：

```text
插件 id
插件 resolver key
插件配置
是否禁用
```

具体插件决定自己注册什么能力：

```text
tool-web-search 插件 → 注册 web_search
tool-web-fetch 插件  → 注册 web_fetch / web_fetch_many
web-search-tavily   → 向 ctx.webSearch 注册 Tavily provider
web-fetch-deepseek  → 向 ctx.webFetch 注册 DeepSeek Fetch provider
```

所以 preset 不需要知道任何工具名。

## 2. 当前文件结构

```text
src/core/preset/
├── standard.yml      # 插件组合声明（唯一的 preset YAML）
├── types.ts          # PluginRef / PresetDefinition / PresetGeneration
├── registry.ts       # ctx.presets：mount / unmount
├── index.ts          # Core 导出
└── README.md         # preset registry 说明

src/app/
├── preset-loader.ts  # YAML → PresetDefinition
├── preset-resolver.ts# resolver key → 插件模块
└── tui.ts            # 只依赖 AgentService

src/plugins/websearch/
├── service.ts        # ctx.webSearch：provider 注册、质量排序与选择
├── tool.ts           # 注册 web_search
├── types.ts          # SearchBackend / SearchResult / SearchError
└── backends/
    ├── deepseek.ts   # DeepSeek provider 插件
    ├── tavily.ts     # Tavily provider 插件
    └── serper.ts     # Serper provider 插件

src/plugins/web-fetch/
├── service.ts        # ctx.webFetch：provider 注册与选择
├── tool.ts           # 注册 web_fetch / web_fetch_many
├── types.ts          # FetchBackend / FetchResult / FetchError
├── fallback.ts       # 可重试错误的 fallback
├── http.ts           # 通用直连 HTTP provider 插件
└── backends/
    ├── deepseek.ts   # DeepSeek Fetch provider 插件
    ├── tavily.ts     # Tavily Extract provider 插件
    └── serper.ts     # Serper Scrape provider 插件
```

`src/core/tools`、`src/core/agent-loop`、`src/core/llm` 等现有 Core 文件没有修改。

## 3. Preset 声明

[src/core/preset/standard.yml](../src/core/preset/standard.yml)：

```yaml
id: standard

plugins:
  - id: web-search-service
    name: web-search-service
    config:
      provider: deepseek
      fallback: tavily

  - id: web-search-tavily
    name: web-search-tavily
    config:
      apiKeyEnv: TAVILY_API_KEY
      baseURLEnv: TAVILY_BASE_URL

  - id: web-search-deepseek
    name: web-search-deepseek
    config:
      apiKeyEnv: DEEPSEEK_API_KEY
      baseURLEnv: DEEPSEEK_BASE_URL

  - id: web-search-serper
    name: web-search-serper
    config:
      apiKeyEnv: SERPER_API_KEY
      baseURLEnv: SERPER_BASE_URL

  - id: web-fetch-service
    name: web-fetch-service
    config:
      provider: deepseek
      fallback: http

  - id: web-fetch-deepseek
    name: web-fetch-deepseek
    config:
      apiKeyEnv: DEEPSEEK_API_KEY
      baseURLEnv: DEEPSEEK_BASE_URL

  - id: web-fetch-tavily
    name: web-fetch-tavily
    config:
      apiKeyEnv: TAVILY_API_KEY
      baseURLEnv: TAVILY_BASE_URL

  - id: web-fetch-serper
    name: web-fetch-serper
    config:
      apiKeyEnv: SERPER_API_KEY
      baseURLEnv: SERPER_SCRAPE_BASE_URL

  - id: web-fetch-http
    name: web-fetch-http

  - id: tool-web-search
    name: tool-web-search

  - id: tool-web-fetch
    name: tool-web-fetch

  - id: tool-read-file
    name: tool-read-file
    config:
      root: .
```

字段含义：

| 字段 | 含义 |
| --- | --- |
| `id` | preset 内的唯一标识，用于诊断和去重 |
| `name` | resolver key，由 `preset-resolver.ts` 映射到插件模块 |
| `config` | 原样传给插件的配置 |
| `disabled` | 为 `true` 时跳过该插件 |

注意：`name` 是插件标识，不是工具名。  
`tool-web-search` 这个插件内部才注册 `web_search`。

## 4. 启动流程

```mermaid
sequenceDiagram
    participant Main as main.ts
    participant Host as Core 宿主服务
    participant Preset as ctx.presets
    participant Loader as preset-loader
    participant Resolver as preset-resolver
    participant Plugin as 插件
    participant Tools as ctx.tools

    Main->>Host: LlmService / SessionStore / ToolRegistry
    Main->>Host: AgentLoop / AgentService
    Main->>Preset: ctx.plugin(PresetRegistry)
    Main->>Loader: loadPresetFile()
    Loader-->>Main: PresetDefinition
    Main->>Preset: mount(definition, resolvePresetPlugin)
    Preset->>Resolver: resolve("tool-web-search")
    Resolver-->>Preset: 插件模块
    Preset->>Plugin: ctx.root.plugin(plugin, config)
    Plugin->>Tools: ctx.tools.register(web_search)
    Preset-->>Main: PresetGeneration
    Main->>Main: runTopic / runTui
```

`main.ts` 不再直接 import `websearch`、`web-fetch` 等能力插件或
`read-file` 工具。它只负责加载宿主服务、读取 preset、挂载 preset，然后启动
CLI/TUI。

## 5. YAML 是怎么被加载的

`src/app/preset-loader.ts` 使用 `yaml` 解析文件：

```ts
const definition = parsePreset(await readFile(path, 'utf8'))
```

默认路径：

```text
src/core/preset/standard.yml
```

可以用环境变量覆盖：

```env
PRESET_FILE=src/core/preset/standard.yml
```

解析后会校验：

- 根节点必须是对象；
- `id` 必须是非空字符串；
- `plugins` 必须是数组；
- 每个插件必须有 `id` 和 `name`；
- 插件 `id` 不能重复；
- `disabled` 必须是布尔值。

YAML 只产生数据，不执行代码。

## 6. Resolver 是怎么找到插件的

`src/app/preset-resolver.ts` 是唯一把 YAML 名字映射到代码的位置：

```ts
const modules = {
  'web-search-service': ...,
  'web-search-deepseek': ...,
  'web-search-tavily': ...,
  'web-search-serper': ...,
  'web-fetch-service': ...,
  'web-fetch-deepseek': ...,
  'web-fetch-tavily': ...,
  'web-fetch-serper': ...,
  'web-fetch-http': ...,
  'tool-web-search': ...,
  'tool-web-fetch': ...,
  'tool-read-file': ...,
}
```

Core 的 `PresetRegistry` 不 import 这些模块，也不认识这些名字。  
它只接受一个 `resolve(name)` 函数。

## 7. Core/preset 做了什么

```mermaid
flowchart LR
    D[PresetDefinition] --> R[PresetRegistry]
    R -->|resolve| F1[Fiber 1]
    R -->|resolve| F2[Fiber 2]
    R -->|resolve| F3[Fiber 3]
    F1 --> G[PresetGeneration]
    F2 --> G
    F3 --> G
    G -->|unmount| X[fiber.dispose]
```

`PresetRegistry` 的核心代码：

```ts
for (const ref of definition.plugins) {
  if (ref.disabled === true) continue
  const plugin = await resolve(ref.name)
  const fiber = await this.ctx.root.plugin(plugin, ref.config)
  fibers.push(fiber)
}
```

卸载时：

```ts
for (const fiber of fibers.reverse()) {
  await fiber.dispose()
}
```

它只保存 fiber，不保存任何工具名。

## 8. 一次 mount 和 unmount

### Mount

```text
src/core/preset/standard.yml
→ parsePreset()
→ PresetDefinition
→ ctx.presets.mount(definition, resolver)
→ resolve('tool-web-search')
→ ctx.root.plugin(toolPlugin)
→ toolPlugin.apply(ctx)
→ ctx.tools.register(web_search)
```

### Unmount

```text
ctx.presets.unmount('standard')
→ fiber.dispose()
→ toolPlugin 的 ctx.effect disposer 执行
→ ctx.tools 移除 web_search
→ 新会话看不到这个工具
```

## 9. 为什么插件必须遵守契约

为了让 preset 能安全挂载和卸载，插件必须：

- 通过 `ctx.tools.register`、`ctx.webSearch.register` 等注册能力；
- 所有注册都返回或绑定 disposer；
- 使用 `ctx.effect`；
- 用 `inject` 声明依赖；
- 不直接 import 其他插件实现；
- 不把状态放在模块级全局变量里；
- 配置可序列化。

例如 `tool-web-search`：

```ts
export const name = 'tool-web-search'
export const inject = ['tools', 'webSearch']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register({
    name: 'web_search',
    // ...
  }), 'tool:web_search')
}
```

`web_search` 这个名字只出现在插件里，不出现在 preset 里。

## 10. TUI 是怎么调用 websearch 的

TUI 不知道 preset，也不知道 websearch。它只拿到 `AgentService`：

```ts
const conversation = agent.open()
```

启动 TUI 前，preset 已经 mount 完成，所以 `AgentLoop.open()` 快照到的工具列表包含 `web_search`。

用户输入问题后：

```mermaid
sequenceDiagram
    participant User
    participant TUI
    participant Agent as AgentService
    participant Loop as AgentLoop
    participant LLM as ctx.llm
    participant Tools as ctx.tools
    participant Search as ctx.webSearch
    participant Provider as Tavily / DeepSeek

    User->>TUI: 帮我搜索最近 AI Agent 产品发布
    TUI->>Agent: conversation.ask(question)
    Agent->>Loop: runTurn(question)
    Loop->>LLM: complete({ messages, tools })
    LLM-->>Loop: assistant tool_call web_search
    Loop->>TUI: onToolCall("web_search", args)
    Loop->>Tools: execute("web_search", args)
    Tools->>Search: search({ query, count })
    Search->>Provider: HTTP 请求
    Provider-->>Search: SearchResult[]
    Search-->>Tools: 结果
    Tools-->>Loop: 格式化文本
    Loop->>TUI: onToolResult("web_search", result)
    Loop->>LLM: complete({ messages + tool result, tools })
    LLM-->>Loop: 最终回答
    Loop-->>TUI: answer
```

TUI 只负责显示工具调用行，不需要知道搜索后端。

## 11. 当前行为

当前 `src/core/preset/standard.yml` 会加载：

- `web-search-service`
- `web-search-tavily`
- `web-search-deepseek`
- `web-search-serper`
- `web-fetch-service`
- `web-fetch-deepseek`
- `web-fetch-tavily`
- `web-fetch-serper`
- `web-fetch-http`
- `tool-web-search`
- `tool-web-fetch`
- `tool-read-file`

启动时验证通过后，`ctx.tools.schemas()` 包含：

```text
web_search, web_fetch, web_fetch_many, read_file
```

`ctx.webSearch.list()` 包含：

```text
tavily, deepseek, serper
```

`ctx.webFetch.list()` 包含：

```text
deepseek, tavily, serper, http
```

Serper 缺少 `SERPER_API_KEY` 时不会注册，以上两个列表会自动少掉 `serper`。

当前 `web-search-service` 配置：

```yaml
provider: deepseek
fallback: tavily
```

当前 `web-fetch-service` 配置：

```yaml
provider: deepseek
fallback: http
```

所以：

- 搜索初始首选 DeepSeek、次选 Tavily，之后 `auto` 按历史结果质量排序；
- 抓取优先走 DeepSeek Fetch，只有可重试错误才切到直接 HTTP；
- provider 配置分别从对应环境变量读取密钥；HTTP 抓取不需要密钥。

## 12. 如何禁用插件

在 presets YAML 里设置：

```yaml
- id: tool-web-search
  name: tool-web-search
  disabled: true
```

这样 `tool-web-search` 不会被加载，`ctx.tools` 里不会有 `web_search`。

注意：如果只禁用 `tool-web-search`，`web-search-service` 和已注册的 provider
仍会加载。如果要完整移除搜索能力，需要同时禁用：

```yaml
- id: web-search-service
  disabled: true
- id: web-search-tavily
  disabled: true
- id: web-search-deepseek
  disabled: true
- id: web-search-serper
  disabled: true
- id: tool-web-search
  disabled: true
```

后续可以增加 group 或 bundle，把这一组作为一个整体启停。

`web_fetch` 同理：`web-fetch-service`、`web-fetch-deepseek`、
`web-fetch-tavily`、`web-fetch-serper`、`web-fetch-http` 和 `tool-web-fetch`
是一组；只禁用 `tool-web-fetch` 会同时移除 `web_fetch` 和 `web_fetch_many`。

## 13. 当前限制

### 13.1 运行中切换 preset 尚未实现

`AgentLoop.open()` 会快照工具列表。当前 TUI 没有 `/preset` 命令，因此：

- preset 在启动时确定；
- 修改 `src/core/preset/standard.yml` 后需要重启 TUI；
- 运行中的会话不会重新读取工具列表。

如果以后要做运行中切换，需要：

1. TUI 关闭旧会话；
2. `ctx.presets.unmount(old)`；
3. mount 新 preset；
4. `agent.open()` 创建新会话。

若要保留旧会话历史并让旧会话继续使用旧插件，则需要 DSH 式代际管理。

### 13.2 插件挂在 root context

当前 `PresetRegistry` 使用 `ctx.root.plugin(...)` 挂载插件，保证插件能访问 root 服务。  
这还不是 DSH 的 per-agent scope 隔离。多 Agent、每个 Agent 使用不同 preset 时，需要进一步的 scope/代际设计。

### 13.3 不做运行时工具热更新

即使手动卸载工具，当前已经 `open()` 的会话仍持有旧工具 schema。  
第一版建议：**启动时确定 preset，重启后生效**。

## 14. 测试

`test/preset.test.ts` 覆盖：

- YAML 解析和字段校验；
- `src/core/preset/standard.yml` 可解析；
- mount 后工具注册出现；
- unmount 后工具注册消失。

`test/websearch.test.ts` 覆盖：

- DeepSeek / Tavily / Serper provider 请求和结果映射；
- 按历史质量切换 provider；
- 显式 provider 跳过排序，未知 provider 被拒绝。

`test/web-fetch.test.ts` 覆盖：

- DeepSeek Fetch、Tavily Extract、Serper Scrape provider 请求和结果映射；
- DeepSeek 可重试错误切到 HTTP provider；
- 不可重试错误不触发 fallback；
- 显式 provider 跳过 fallback；
- HTTP provider 的 HTML 提取、分页链接和 URL 校验；
- `web_fetch_many` 的批量过滤、逐 URL 错误和参数校验。

## 15. 与官方 DSH 的对应关系

| 官方 DSH | 本项目 |
| --- | --- |
| `packages/preset/agent-preset-registry` | `src/core/preset/registry.ts` |
| `packages/preset/agent-preset` | `src/core/preset/standard.yml` |
| bundle preset YAML | `src/core/preset/standard.yml` |
| Cordis Loader | `src/app/preset-loader.ts` + `preset-resolver.ts` |
| `dsh-tool-web` | `src/plugins/websearch/tool.ts` + `src/plugins/web-fetch/tool.ts` |
| `ctx.web` | `ctx.webSearch` + `ctx.webFetch` |
| `dsh-web-search-deepseek` | `src/plugins/websearch/backends/deepseek.ts` |
| `dsh-web-search-deepseek` 的替代后端 | `backends/tavily.ts`、`backends/serper.ts` |
| 抓取 provider | `web-fetch/backends/{deepseek,tavily,serper}.ts`、`http.ts` |

本项目的版本更小：

- 没有 profile、Remote、设置页、插件市场；
- 没有 scope 隔离和运行时代际；
- 没有动态安装插件包；
- 先支持“启动时按 YAML 组合插件”。

## 16. 总结

```text
Preset 管理插件。
插件管理工具和服务。
Cordis fiber 管理生命周期。
```

因此：

- Preset 不知道 `web_search`；
- 所有符合契约的插件都可以由 preset 管理；
- 加载/卸载通过 Cordis fiber 完成；
- TUI 只通过 `AgentService` 和工具事件工作；
- 运行中热切换需要后续的代际设计。
