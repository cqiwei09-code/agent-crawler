# core/agent-loop

## 1. 文件职责

`src/core/agent-loop` 目前只有一个 TypeScript 文件：[index.ts](index.ts)。

它负责一次独立的模型/工具对话循环：

- 接收一个已经校验过的用户问题；
- 构造 system/user 初始消息；
- 请求模型；
- 按顺序执行模型返回的工具调用；
- 把工具结果追加回对话；
- 没有工具调用时返回最终文本；
- 达到轮次上限时终止并报错。

这是一个纯函数模块，不是 Cordis 服务或插件。它不创建 Context、不注册
`ctx.*` 服务，也不保存 session。插件组合和 `ctx.agent` 服务在
[core/agent](../agent/index.ts) 和 [main.ts](../../main.ts) 中。

## 2. 导出与函数用途

### 2.1 `RunOptions`

[index.ts:11](index.ts#L11)

```ts
interface RunOptions {
  signal?: AbortSignal
  onToolCall?: (name: string, argumentsJson: string) => void
  onToolResult?: (name: string, result: string) => void
}
```

用途：一次运行的可选副作用和取消入口。

- `signal`：转发给模型请求和工具执行；当前项目没有调用方传入。
- `onToolCall`：每次执行工具前调用，参数是工具名和原始 JSON 参数文本。
- `onToolResult`：每次工具执行结束后调用，包括工具抛错、错误被转换成
  `Tool error: ...` 文本的情况。

`src/main.ts` 用这两个回调向标准错误输出工具进度：

- [main.ts:58](../../main.ts#L58) 输出工具名和参数前 200 个字符；
- [main.ts:61](../../main.ts#L61) 输出结果长度。

`core/agent` 重新导出了这个类型，但当前没有其他文件从 `core/agent` 导入它。

### 2.2 `AgentLoopOptions`

[index.ts:18](index.ts#L18)

```ts
interface AgentLoopOptions extends RunOptions {
  apiKey: string
  baseURL: string
  model: string
  systemPrompt: string
  tools: Pick<ToolRegistry, 'schemas' | 'execute'>
}
```

用途：一次 `runAgentLoop` 调用所需的全部配置。

- `apiKey`、`baseURL`、`model`：透传给 `chatCompletion`。
- `systemPrompt`：作为第一条 system 消息；agent-loop 不直接 import
  `core/system-prompt`。
- `tools`：只要求 `schemas()` 和 `execute()` 两个方法。运行时传入的是
  `ctx.tools`（`ToolRegistry`），但类型上排除了 `register()` 和 `list()`，
  避免 loop 依赖注册表内部。

### 2.3 `MAX_ROUNDS`

[index.ts:27](index.ts#L27)

```ts
const MAX_ROUNDS = 8
```

用途：限制一次运行中最多请求多少次 assistant turn，防止工具调用循环
无限进行。它不是用户可配置项。

### 2.4 `runAgentLoop()`

[index.ts:36](index.ts#L36)

```ts
runAgentLoop(question, options): Promise<string>
```

主要流程：

1. 创建消息数组，依次放入 `options.systemPrompt` 和 `question`。
2. 最多循环 8 轮。每轮调用一次非流式 `chatCompletion`。
3. 把 assistant 的文本和 tool calls 追加到消息数组。
4. 没有 tool call 时，返回 `result.content.trim()`。
5. 有 tool call 时，按返回顺序逐个调用 `callTool()`，每个结果以
   `role: 'tool'` 和对应的 `toolCallId` 追加回消息数组。
6. 8 轮结束后仍没有最终回答，抛出
   `agent reached 8 rounds without a final answer`。

行为边界：

- `question` 不在这里再次 trim 或校验；`AgentService.run` 在调用前已经
  trim 并拒绝空主题。
- 模型请求失败不会被本函数捕获，会抛给 `AgentService` 和 CLI。
- 工具执行失败会被转换成给模型看的文本，不会中断整个循环。
- 第 8 轮如果仍然返回 tool calls，会先执行这些工具并追加结果，然后因
  轮次耗尽抛错；不会发起第 9 次模型请求。
- 没有流式输出、并行工具执行、重试、session 持久化或中断后的恢复逻辑。

### 2.5 `callTool()`

[index.ts:71](index.ts#L71)

```ts
callTool(call, options): Promise<string>
```

用途：执行一个模型返回的工具调用，并把执行结果统一成字符串。

流程：

1. 调用 `options.onToolCall?.(call.name, call.arguments)`。
2. 调用 `options.tools.execute(call.name, call.arguments, options.signal)`。
3. 捕获工具异常，把输出改成 `Tool error: <message>`。
4. 调用 `options.onToolResult?.(call.name, output)`，错误文本也会被通知。
5. 返回 output，供 `runAgentLoop` 写入 tool 消息。

注意：

- `onToolCall` 和 `onToolResult` 自身抛错时不会被这里捕获；错误会直接
  中断本轮循环。
- `options.tools.execute()` 负责解析 JSON 参数、查找工具并调用具体工具；
  本函数不解析参数。

## 3. 调用关系

### 3.1 谁调用本模块

唯一的项目内调用方是 [core/agent/index.ts](../agent/index.ts)：

```text
src/main.ts
└── ctx.agent.run(topic, hooks)
    └── AgentService.run()
        └── runAgentLoop(question, options)
```

具体位置：

- `src/main.ts:57` 调用 `agent.run(...)`；
- `src/core/agent/index.ts:69` 调用 `runAgentLoop(...)`；
- `src/core/agent/index.ts:12` 重新导出 `RunOptions`，但当前没有其他使用方。

没有其他文件直接 import `runAgentLoop`，也没有测试直接调用它。

### 3.2 本模块调用什么

- [core/llm/deepseek.ts](../llm/deepseek.ts) 的 `chatCompletion()`：
  发起一次非流式 chat-completions 请求。
- `options.tools.schemas()`：把注册工具转换成模型可见的 function schema。
- `options.tools.execute(name, rawArguments, signal)`：执行一个具体工具。
  注册表位于 [core/tools/registry.ts](../tools/registry.ts)，具体工具在
  [src/tools](../../tools/) 下。

它不 import：

- `core/agent`；
- `core/system-prompt`；
- Cordis；
- 任何具体工具或服务商。

### 3.3 运行时调用图

```text
src/main.ts
└── ctx.agent.run(topic, hooks)
    └── core/agent.AgentService.run()
        └── core/agent-loop.runAgentLoop()
            ├── core/llm/deepseek.chatCompletion()
            ├── ctx.tools.schemas()
            └── callTool()
                └── ctx.tools.execute()
                    └── 具体工具.execute()
```

`core/agent` 依赖 `core/agent-loop`；反过来不成立。`core/agent-loop` 通过
传入的 `tools` 对象和 `chatCompletion` 使用能力，不直接依赖 Cordis 服务
定位。

## 4. 与 DeepSeek Harness 对照

按 README 标注的 `deepseek-harness` `dsh-v0.2.2-rc.1` 核对，对应文件是：

- `packages/core/agent-loop/src/agent.ts`：`ReactLoopAgent` 驱动；
- `packages/core/agent-loop/src/index.ts`：`AgentLoop` 服务和 AgentFactory。

上游 `index.ts` 的 `AgentLoop extends Service implements AgentFactory`，注入
`agents`、`sessions`、`llm`、`tools`、`systemPrompt`、`sessionProjections`，
负责创建、恢复和销毁 Agent，并维护 configured agents 与生命周期。
本项目没有对应的 `AgentLoop` 服务：`core/agent` 的 `AgentService` 负责
单次运行入口，`src/main.ts` 负责插件组合，本模块只保留循环本身。

### 4.1 上游 `ReactLoopAgent` 的主要职责

上游的 `ReactLoopAgent` 是一个长期存在的 Agent 驱动，包含：

- `send()`、`followup()`、`steer()`、`inject()`、`cancel()`：向 inbox 投递
  输入或取消；
- `wakeDriver()`、`whenIdle()`、`kick()`：启动和收敛一次驱动；
- `preStep()`：认领输入、解析模型选择、解析工具集、组装 system prompt；
- `turn()`：打开和结束一个 turn，处理多个 step；
- `step()`：准备请求、处理流式响应、执行工具、处理重试和恢复；
- `prepareRequest()`、`buildRequest()`：处理请求头、模型配置和消息快照。

此外还依赖 `@deepseek-ai/dsh-agent`、`dsh-llm`、`dsh-session`、
`dsh-system-prompt`、`dsh-tools`、`dsh-scope` 等包。

### 4.2 本项目对应的部分

本项目的 [index.ts](index.ts) 只保留了上游 `ReactLoopAgent.turn/step` 中最小的
“模型 → 工具 → 工具结果 → 模型”路径：

| 本项目 | 上游大致对应 |
| --- | --- |
| `runAgentLoop()` 的 for 循环 | `ReactLoopAgent.turn()` / `step()` |
| 初始 system/user 消息 | `preStep()` 和请求组装的一小部分 |
| `options.tools.schemas()` / `execute()` | `tools.resolve()` / `tools.execute()` 的简化版 |
| `callTool()` 的异常转文本 | 上游工具恢复机制的一小部分 |
| `MAX_ROUNDS` | 本项目的简化终止条件，不是上游的完整 turn/step 生命周期 |

### 4.3 主动没有实现的层次

以下能力属于上游设计，本项目当前**没有**实现，也不应当被误认为本模块已经
具备：

- session、turn/step 事件日志和恢复；
- inbox、steer/followup/inject；
- 模型选择和 projection；
- system prompt 组装与 request header；
- 流式响应、并行工具、工具恢复、重试策略；
- Agent 工厂、持久化、scope 和生命周期管理。

这些差异是本项目当前的主动裁剪，不是本次瘦身的候选。

## 5. 瘦身候选与影响

### 候选 1：`RunOptions.signal`

**证据**

- `signal` 只在 [index.ts:12](index.ts#L12) 定义，在
  [index.ts:49](index.ts#L49) 和 [index.ts:75](index.ts#L75) 转发。
- 全项目调用方 `src/main.ts:57` 只传入 `onToolCall` 和 `onToolResult`，
  没有传入 `signal`。
- `AgentService.run()` 的默认参数是空对象；没有其他地方调用它。
- 当前 `test/` 中没有 agent-loop 测试。

**影响**

- 删除它可以少一个可选字段和两处条件转发，接口更小。
- 同时会失去调用方主动取消模型请求和工具执行的能力。
- 模型请求仍有 120 秒超时；`web_search` 和 `web_fetch` 也各有自己的超时。
- 如果后续加入可取消的长任务，需要重新引入。

**建议**

这是目前唯一有明确“当前无调用方”证据的候选。若目标是严格最小，可以在
下一轮删除；若希望保留未来取消入口，则应保留。本轮不删除。

### 候选 2：`core/agent` 对 `RunOptions` 的重导出

**证据**

- [core/agent/index.ts:12](../agent/index.ts#L12) 重新导出 `RunOptions`；
- `rg` 没有发现其他文件从 `core/agent` 导入这个类型；
- `src/main.ts` 使用的是对象字面量，不依赖该类型导出。

**影响**

- 只影响类型 API，不影响运行时行为。
- 它属于 `core/agent` 文件，不是 `core/agent-loop` 的代码；本轮不处理。

### 不建议删除或合并的内容

- `onToolCall` / `onToolResult`：`src/main.ts` 正在使用，删除会丢失工具进度
  输出。
- `callTool()`：虽然只调用一次，但它集中了回调顺序、工具执行和错误转文本；
  内联会降低主循环的可读性。
- `AgentLoopOptions` 与 `RunOptions` 分开：前者是运行配置，后者是外部
  可选钩子；合并会把调用方钩子和内部依赖混在一起。
- `tools: Pick<ToolRegistry, 'schemas' | 'execute'>`：它明确限制了 loop 对
  注册表的依赖，不应放宽为完整 `ToolRegistry`。
- `systemPrompt` 作为参数传入：如果改为在 agent-loop 内 import
  `SYSTEM_PROMPT`，会把本模块与提示词模块耦合，违背当前分层。
- `MAX_ROUNDS`：用于防止无限工具循环，不能删除；是否改成配置项需要新的
  产品需求，不是本轮的瘦身范围。

## 6. 本轮结论

- `core/agent-loop` 是一个约 80 行、单文件、无 Cordis 状态的最小循环。
- 代码没有被 `core/agent` 之外的其他模块直接调用。
- 除 `RunOptions.signal` 外，没有发现可以仅凭当前调用关系就安全删除的
  功能；其余导出、回调和 helper 都有调用方或明确的边界作用。
- 本轮只完成静态分析和文档更新，没有删除或修改 TypeScript 代码，也没有
  运行测试或提交。
