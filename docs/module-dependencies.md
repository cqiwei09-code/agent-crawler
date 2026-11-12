# 模块依赖图

本文按当前代码的实际 `import`、Cordis 服务注入和调用关系整理。`src/core`
按 DeepSeek Harness 的结构分阶段搭建；复制文件保留来源标记，但不安装
`@deepseek-ai/dsh-*` 运行包。

## 插件组合

`src/main.ts` 是唯一组合根，加载顺序如下：

```text
LlmService          → ctx.llm
llm-deepseek        → 向 ctx.llm 注册 DeepSeek 适配器
SystemPrompt        → ctx.systemPrompt
SessionStore        → ctx.sessions
ToolRegistry        → ctx.tools
web-search / web-fetch / read-file
                    → 向 ctx.tools 注册具体工具
AgentLoop           → ctx.agentLoop（注入 llm/tools/systemPrompt/sessions）
AgentService        → ctx.agent（注入 agentLoop）
```

`static inject` 让 Cordis 在依赖就绪后再构造服务；`main.ts` 的加载顺序
同时按依赖从低到高排列，便于阅读。

## import 关系

```text
src/main.ts
├── src/core/llm/index.ts
├── src/core/llm/deepseek.ts
├── src/core/system-prompt/index.ts
├── src/core/session/index.ts
├── src/core/tools/registry.ts
├── src/core/agent-loop/index.ts
├── src/core/agent/index.ts
└── src/tools/{web-search,web-fetch,read-file}.ts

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
└── ./assistant-stream.ts, ./brand.ts, ./call-config.ts,
    ./message.ts, ./runtime.ts, ./types.ts

src/core/llm/runtime.ts
├── @deepseek-ai/cordis
├── ./message.ts
└── ./types.ts                            （类型）

src/core/llm/deepseek.ts
├── @deepseek-ai/cordis                  （Context 类型）
├── ./brand.ts
├── ./message.ts                         （Message 类型）
├── ./runtime.ts                         （LlmAdapter 等类型）
└── ./types.ts                           （内容块、Token、工具类型）

src/core/llm/message.ts
├── node:crypto
├── src/core/support/brand.ts
├── src/core/support/values.ts
├── ./brand.ts                           （类型）
└── ./types.ts                           （类型）

src/core/llm/{brand,call-config,assistant-stream}.ts
└── src/core/support/brand.ts 或 ./types.ts

src/core/tools/registry.ts
├── @deepseek-ai/cordis
└── [type] src/core/llm/index.ts

src/core/system-prompt/index.ts
└── @deepseek-ai/cordis

src/core/session/index.ts
├── @deepseek-ai/cordis
├── src/core/scope/index.ts
├── src/core/support/{brand,values,typert-protocol}.ts
├── ./types.ts, ./surface.ts, ./request-header.ts, ./tool-history.ts, ./fork.ts
└── src/core/llm/index.ts

src/core/session/{types,repair,request-header,surface,tool-history}.ts
└── src/core/support/*、src/core/llm/index.ts、同目录类型文件

src/core/session-projection/index.ts
├── @deepseek-ai/cordis
├── zod
├── src/core/session/index.ts
└── ./types.ts

src/core/session-persistence/{index,handle,errors,storage-contract,revision}.ts
└── @deepseek-ai/cordis、src/core/session/index.ts、
    src/core/support/{brand,values}.ts

src/core/scope/*             → @deepseek-ai/cordis
src/core/support/brand.ts    → 无 import
src/core/support/values.ts   → 无 import
src/core/support/typert-protocol.ts → 无 import
```

`src/tools/*` 不 import 任何 `src/core` 文件；它们只 import Cordis 的
`Context` 和 Node 内置模块，通过 `ctx.tools` 登记工具。

## 运行时调用

```text
src/main.ts
└── ctx.agent.run(topic)
    └── core/agent.AgentService.run()
        └── ctx.agentLoop.run(question)
            ├── ctx.systemPrompt.render()
            ├── ctx.tools.schemas()
            ├── ctx.sessions.prepare/enter/announce
            ├── session.append(system/message, user/message, request/header)
            ├── ctx.llm.complete({ messages: session.deriveMessages() })
            │   └── DeepSeekAdapter.complete()
            │       └── fetch(/chat/completions)
            ├── session.append(assistant/message)
            ├── ctx.tools.execute(name, arguments, signal)
            │   └── 已注册的具体工具.execute()
            ├── session.append(tool/call, tool/result)
            └── 无工具调用时返回最终文本；最后 detach session

启动时：
src/tools/*.apply(...)
└── ctx.tools.register(...)
```

## 未接入的模块

- `src/core/session-projection`：已复制并声明 `ctx.sessionProjections`，
  没有在 `main.ts` 注册，也没有 projection 定义或调用方。
- `src/core/session-persistence`：只有抽象接口和共享校验，没有 JSONL
  后端或调用方。
- `src/core/scope`：被 session import，不注册 `ctx.*` 服务。
- `src/core/support`：被 session 和 llm 使用，不注册服务。

## 结论

- `ctx.agent` 只依赖 `ctx.agentLoop`；循环能力通过 Cordis 服务组合，不
  在 agent 或 main 中内联。
- `ctx.agentLoop` 同时依赖 LLM、工具、提示词和 session 四个服务；它不
  import 具体工具、DeepSeek 客户端或 agent。
- `ctx.llm` 只认 provider-neutral 消息和 `LlmAdapter`；DeepSeek wire
  格式留在适配器插件内。
- `ctx.tools` 不 import 具体工具或服务商；工具通过插件注册。
- `ctx.systemPrompt` 是叶子服务，不 import 其他本项目模块。
- `src/main.ts` 是唯一组合根，也是唯一 import 具体工具和 DeepSeek 适配器
  的地方。
- session 已进入最小闭环；projection 和 persistence 仍保持“已搭建、未
  接线”的状态，未在本阶段瘦身或删除。
