# Preset 与插件管理

Preset 是一份插件组合声明，不是工具实现。它不知道 `web_search` 或 Tavily
的存在，只知道要加载哪些插件。

## 1. 一句话结论

Preset 只管理四件事：

```text
插件 id
插件 resolver key
插件配置
是否禁用
```

插件自己决定注册什么能力：

```text
tool-web-search  → 注册 web_search
tool-web-fetch   → 注册 web_fetch / web_fetch_many
web-search-tavily  → 向 ctx.webSearch 注册 Tavily
web-fetch-deepseek → 向 ctx.webFetch 注册 DeepSeek Fetch
```

所以 preset 里看不到任何工具名。

## 2. 文件结构

```text
src/core/preset/
├── standard.yml      # 插件组合声明
├── types.ts          # PluginRef / PresetDefinition / PresetGeneration
├── registry.ts       # ctx.presets：mount / unmount
├── index.ts          # Core 导出
└── README.md

src/app/
├── preset-loader.ts   # YAML → PresetDefinition
├── preset-resolver.ts # 内置键或相对路径 → 插件模块
└── tui.ts             # 只依赖 AgentService
```

`src/core/tools`、`src/core/agent-loop`、`src/core/llm` 没有为 preset 改动。

## 3. Preset 声明

[standard.yml](../src/core/preset/standard.yml)：

```yaml
id: standard

plugins:
  - id: tool-memory
    name: tool-memory
    config:
      file: default

  - id: web-search-service
    name: web-search-service
    config:
      provider: deepseek
      fallback: tavily
      strategy: parallel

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
      fallbacks:
        - tavily
        - serper
        - http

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
| `id` | preset 内唯一标识，用于诊断和去重 |
| `name` | resolver key，由 `preset-resolver.ts` 映射到模块 |
| `config` | 原样传给插件 |
| `disabled` | 为 `true` 时跳过 |

`name` 是插件标识，不是工具名。`tool-web-search` 这个插件内部才注册
`web_search`。

## 4. 启动流程

```text
main.ts
  1. 加载宿主服务
       LlmService / SessionStore / ToolRegistry
       AgentLoop / AgentService
  2. 加载 preset 注册表
       ctx.plugin(PresetRegistry)
  3. 读取 YAML
       loadPresetFile() → PresetDefinition
  4. 挂载
       ctx.presets.mount(definition, resolvePresetPlugin)
         └─ 对每个插件：
              resolve(name) → 插件模块
              ctx.root.plugin(plugin, config)
              plugin.apply(ctx) → ctx.tools.register(...)
  5. 启动
       runTopic() 或 runTui()
```

`main.ts` 不直接 import 能力插件或 `read_file`。它只负责加载宿主服务、
读取 preset、挂载，然后启动 CLI 或 TUI。

## 5. YAML 怎么加载

`src/app/preset-loader.ts` 用 `yaml` 解析：

```ts
const definition = parsePreset(await readFile(path, 'utf8'))
```

默认路径 `src/core/preset/standard.yml`，可用 `PRESET_FILE` 覆盖。

解析后会校验：

- 根节点是对象；
- `id` 是非空字符串；
- `plugins` 是数组；
- 每个插件有 `id` 和 `name`；
- 插件 `id` 不重复；
- `disabled` 是布尔值。

YAML 只产生数据，不执行代码。

## 6. Resolver 怎么找插件

`src/app/preset-resolver.ts` 有两种解析方式：

**内置键**：固定映射表，随项目发布：

```ts
const modules = {
  'tool-memory': ...,
  'web-search-service': ...,
  'tool-web-search': ...,
  'tool-read-file': ...,
}
```

**相对路径**：以 `./` 或 `../` 开头时，按路径动态 `import()`：

```yaml
plugins:
  - id: my-tool
    name: ../plugins/my-tool/index.ts
```

路径从**宿主自己的 `app` 目录**解析：

- 源码运行（tsx）：`src/app` → `src/plugins/...`
- 编译运行（node）：`lib/app` → `lib/plugins/...`

同一份 YAML 在两种模式下都能用，因为 `import.meta.url` 跟着当前运行的
文件走。模块可以是 Cordis 插件模块（导出 `apply()`），也可以是
`export default` 的插件对象。

新增插件时，写模块 + 在 YAML 加一条即可，`src/app` 不需要改任何代码。

`PresetRegistry` 不 import 这些模块，也不认识这些名字，只接受一个
`resolve(name)` 函数。

## 7. PresetRegistry 做什么

```text
PresetDefinition（YAML 解析结果）
   │
   ▼
PresetRegistry.mount()
   │ 逐个 resolve + ctx.root.plugin()
   ├──▶ Fiber 1  ← tool-memory
   ├──▶ Fiber 2  ← web-search-service
   └──▶ Fiber 3  ← tool-web-search
   │
   ▼
PresetGeneration（保存这些 fiber）
   │ unmount()
   ▼
fiber.dispose() × N（倒序）
```

核心代码：

```ts
for (const ref of definition.plugins) {
  if (ref.disabled === true) continue
  const plugin = await resolve(ref.name)
  const fiber = await this.ctx.root.plugin(plugin, ref.config)
  fibers.push(fiber)
}
```

卸载时倒序 dispose。它只保存 fiber，不保存工具名。

## 8. mount 和 unmount

Mount：

```text
standard.yml
→ parsePreset()
→ ctx.presets.mount(definition, resolver)
→ resolve('tool-web-search')
→ ctx.root.plugin(toolPlugin)
→ toolPlugin.apply(ctx)
→ ctx.tools.register(web_search)
```

Unmount：

```text
ctx.presets.unmount('standard')
→ fiber.dispose()
→ 插件的 ctx.effect disposer 执行
→ ctx.tools 移除 web_search
→ 新会话看不到这个工具
```

## 9. 插件要遵守的契约

为了让 preset 能安全挂载和卸载，插件必须：

- 通过 `ctx.tools.register`、`ctx.webSearch.register` 等注册能力；
- 注册返回 disposer；
- 用 `ctx.effect` 管理生命周期；
- 用 `inject` 声明依赖；
- 不直接 import 其他插件实现；
- 不把状态放在模块级全局变量；
- 配置可序列化。

例如：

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

`web_search` 只出现在插件里，不出现在 preset 里。

## 10. TUI 怎么调到 websearch

TUI 不知道 preset，也不知道 websearch，只拿到 `AgentService`：

```ts
const conversation = agent.open()
```

启动 TUI 前 preset 已挂载，所以 `AgentLoop.open()` 快照到的工具列表里有
`web_search`。

```text
用户输入 "帮我搜索最近 AI Agent 产品发布"
   │
   ▼
TUI → AgentService.ask()
   │
   ▼
AgentLoop.runTurn()
   │  ctx.llm.complete({ messages, tools })
   ▼
模型返回 tool_call: web_search
   │
   ▼
TUI 显示工具行 onToolCall
   │
   ▼
ctx.tools.execute('web_search', args)
   │
   ▼
ctx.webSearch.search()
   │
   ▼
provider HTTP 请求 → SearchResult[]
   │
   ▼
工具格式化 → tool/result 写回 session
   │
   ▼
AgentLoop 再次调用模型 → 最终回答
```

TUI 只显示工具调用行，不关心后端。

## 11. 当前加载了什么

标准 preset 会加载：

```text
tool-memory
web-search-service
web-search-tavily / deepseek / serper
web-fetch-service
web-fetch-deepseek / tavily / serper / http
tool-web-search
tool-web-fetch
tool-read-file
```

启动后：

```text
ctx.tools.schemas()  → web_search, web_fetch, web_fetch_many, read_file
ctx.webSearch.list() → tavily, deepseek, serper
ctx.webFetch.list()  → deepseek, tavily, serper, http
```

Serper 缺 `SERPER_API_KEY` 时不会注册，列表里会自动少掉它。

当前搜索配置：

```yaml
provider: deepseek
fallback: tavily
strategy: parallel
```

`parallel` 会并发调用三家并合并去重；单次调用可用 `strategy` 参数改成
`cascade`。

当前抓取配置：

```yaml
provider: deepseek
fallbacks: [tavily, serper, http]
```

按顺序尝试，只有可重试错误才切下一个。

`tool-memory` 用 `file: default`，经验写到项目
`.agent-crawler/tool-memory.json`。

## 12. 怎么禁用插件

```yaml
- id: tool-web-search
  name: tool-web-search
  disabled: true
```

这样 `ctx.tools` 里不会有 `web_search`。

但 `web-search-service` 和 provider 仍会加载。要完整移除搜索能力，需要一起禁用：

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

`web_fetch` 同理：service、四个 provider 和 `tool-web-fetch` 是一组。

## 13. 当前限制

### 13.1 不能运行中切换 preset

`AgentLoop.open()` 会快照工具列表，TUI 也没有 `/preset` 命令，所以：

- preset 在启动时确定；
- 改完 `standard.yml` 要重启；
- 运行中的会话不会重新读取工具列表。

以后要做，需要：关闭旧会话 → unmount → mount 新 preset → `agent.open()`。
若要保留旧会话历史，还需要代际管理。

### 13.2 插件挂在 root context

`PresetRegistry` 用 `ctx.root.plugin(...)`，保证插件能访问 root 服务。
这还不是 per-agent scope 隔离。

### 13.3 相对路径插件的编译要求

相对路径写的是**运行时真实存在的文件**。源码模式下写 `.ts`，编译模式下
写 `.js`。两种模式共用一份 YAML 时，需要保证 `.ts` 和 `.js` 都在
（例如构建产物与源码并存），或者按运行模式选择 preset 文件
（`PRESET_FILE` 环境变量）。

### 13.4 不做运行时工具热更新

即使手动卸载工具，已 `open()` 的会话仍持有旧 schema。建议启动时确定
preset，重启后生效。

## 14. 测试

`test/preset.test.ts`：

- YAML 解析和字段校验；
- `standard.yml` 可解析；
- mount 后工具出现；
- unmount 后工具消失。

`test/websearch.test.ts`：

- 三家 provider 的请求和映射；
- 按历史质量切换；
- `parallel` 合并去重；
- 显式 provider 跳过排序；
- tool-memory 学习。

`test/web-fetch.test.ts`：

- 四个 provider 的请求和映射；
- 链式 fallback 与不可重试中断；
- 显式 provider 跳过链；
- HTML 提取、分页、批量过滤；
- tool-memory 学习。

## 15. 和官方 DSH 的对应

| 官方 DSH | 本项目 |
| --- | --- |
| `agent-preset-registry` | `src/core/preset/registry.ts` |
| `agent-preset` | `src/core/preset/standard.yml` |
| Cordis Loader | `src/app/preset-loader.ts` + `preset-resolver.ts` |
| `dsh-tool-web` | `websearch/tool.ts` + `web-fetch/tool.ts` |
| `ctx.web` | `ctx.webSearch` + `ctx.webFetch` |
| 搜索 provider | `websearch/backends/{deepseek,tavily,serper}.ts` |
| 抓取 provider | `web-fetch/backends/{deepseek,tavily,serper}.ts`、`http.ts` |

本项目更小：没有 profile、设置页、插件市场、scope 隔离和动态安装。

## 16. 总结

```text
Preset 管理插件。
插件管理工具和服务。
Cordis fiber 管理生命周期。
```

所以 preset 不知道 `web_search`；加载和卸载都通过 fiber 完成；TUI 只依赖
`AgentService`。
