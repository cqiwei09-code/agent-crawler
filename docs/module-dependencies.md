# 模块依赖图

本文只按当前代码的实际 `import` 和调用关系整理。`src/core` 按 DeepSeek
Harness 的结构分阶段搭建；第一阶段复制文件保留来源标记，但不安装
`@deepseek-ai/dsh-*` 运行包。

## import 关系

```text
src/main.ts
├── src/core/agent
│   ├── src/core/agent-loop
│   │   ├── src/core/llm/deepseek
│   │   └── [type] src/core/tools/registry
│   ├── src/core/system-prompt
│   └── [type] src/core/tools/registry
├── src/core/tools/registry
└── src/tools/web-search.ts
    src/tools/web-fetch.ts
    src/tools/read-file.ts

src/core/scope/index.ts
└── @deepseek-ai/cordis
src/core/scope/store.ts
├── ./index.ts
└── @deepseek-ai/cordis

src/core/session/index.ts
├── @deepseek-ai/cordis
├── src/core/scope/index.ts
├── src/core/support/brand.ts
├── src/core/support/values.ts
├── src/core/support/typert-protocol.ts      （类型增强）
├── ./types.ts, ./surface.ts, ./request-header.ts, ./tool-history.ts, ./fork.ts
└── src/core/llm/index.ts
src/core/session/types.ts       → src/core/support/brand.ts,
                                  src/core/support/values.ts,
                                  src/core/support/typert-protocol.ts,
                                  src/core/llm/index.ts
src/core/session/repair.ts      → src/core/support/brand.ts,
                                  src/core/support/values.ts,
                                  src/core/llm/index.ts, ./types.ts
src/core/session/request-header.ts → src/core/llm/index.ts, ./types.ts
src/core/session/surface.ts     → src/core/llm/index.ts, ./types.ts,
                                  ./known-event-types.ts
src/core/session/tool-history.ts → src/core/support/values.ts,
                                  src/core/llm/index.ts, ./types.ts
src/core/session/fork.ts        → ./repair.ts, ./types.ts
src/core/session/preparation.ts → ./index.ts
src/core/session/seq-ranges.ts  → ./types.ts

src/core/session-projection/index.ts
├── @deepseek-ai/cordis
├── zod
├── src/core/session/index.ts
└── ./types.ts
src/core/session-projection/types.ts
└── 无 import（仅类型）

src/core/session-persistence/index.ts
├── @deepseek-ai/cordis
├── src/core/session/index.ts
├── ./errors.ts
├── ./handle.ts
├── ./revision.ts
└── ./storage-contract.ts
src/core/session-persistence/handle.ts
└── src/core/session/index.ts    （类型）
src/core/session-persistence/errors.ts
└── src/core/session/index.ts
src/core/session-persistence/revision.ts
└── src/core/support/brand.ts    （类型）
src/core/session-persistence/storage-contract.ts
├── src/core/session/index.ts
├── src/core/support/values.ts
└── ./errors.ts

src/core/support/brand.ts
└── 无 import（纯类型与函数）
src/core/support/values.ts
└── 无 import（仅用 JavaScript 内置对象）
src/core/support/typert-protocol.ts
└── 无 import（仅类型声明与模块增强）

src/core/llm/index.ts
├── ./assistant-stream.ts
├── ./brand.ts
├── ./call-config.ts
└── ./types.ts
src/core/llm/brand.ts
└── src/core/support/brand.ts
src/core/llm/message.ts
├── ./brand.ts
└── ./types.ts                  （类型）
src/core/llm/types.ts
├── ./brand.ts
└── ./message.ts                （类型再导出）
src/core/llm/call-config.ts
└── ./brand.ts
src/core/llm/assistant-stream.ts
├── ./brand.ts
└── ./types.ts
src/core/llm/deepseek.ts
└── 无本项目 import（使用全局 fetch）
```

`src/tools/*` 不 import 任何 `src/core` 文件；它们只 import Cordis 的
`Context` 和 Node 内置模块。

## 运行时调用

```text
src/main.ts
├── ctx.plugin(...) 注册 ToolRegistry、三个工具和 AgentService
└── ctx.agent.run(topic)
    └── src/core/agent.run(...)
        └── src/core/agent-loop.runAgentLoop(...)
            ├── src/core/llm/deepseek.chatCompletion(...)
            └── ctx.tools.schemas() / execute(...)
                └── 已注册的具体工具.execute(...)

启动时：
src/tools/*.apply(...)
└── ctx.tools.register(...)

当前未接入：
src/core/session（已复制源码并完成编译依赖本地化，未在 main.ts 注册，也没有调用方）
src/core/session-projection（未在 main.ts 注册，也没有 projection 定义或调用方）
src/core/session-persistence（只有抽象接口，未在 main.ts 注册，也没有后端实现或调用方）
```

## 结论

- `core/agent` 依赖 `core/agent-loop`；反过来不成立。
- `core/agent-loop` 不 import `core/agent`，也不 import `core/system-prompt`；
  prompt 由调用方作为字符串传入。
- `core/system-prompt` 是叶子模块，不 import 其他本项目模块。
- `core/llm/deepseek.ts` 不 import 本项目模块；`core/llm` 的协议文件依赖
  `core/support/brand`，并被 `core/session` import。
- `src/tools` 不 import 注册表文件，而是通过 `ctx.tools` 服务登记工具。
- `src/main.ts` 是组合根，也是唯一 import 具体工具的地方。
- `core/scope` 已按上游复制，目前被 `core/session` 的 `index.ts` import；
  它仍不注册 `ctx.*` 服务。
- `core/support/brand` 已按上游复制，被 `core/session` 的
  `index.ts`、`repair.ts`、`types.ts` import；它没有运行时依赖，也不注册
  `ctx.*` 服务。
- `core/support/values` 已按 session 实际依赖复制，被 `core/session` 的
  `index.ts`、`repair.ts`、`tool-history.ts`、`types.ts` import；它没有外部
  运行时依赖，也不注册 `ctx.*` 服务。
- `core/support/typert-protocol` 已按 session 编译所需复制，被
  `core/session` 的 `index.ts`、`types.ts` 用于类型导入和模块增强；它没有
  运行时实现，`TypertRegistryContract` 暂时只保留 `lookups`。
- `core/llm` 已按 session 编译所需复制消息、工具、调用配置、错误和流记录
  类型，session 通过本地 `core/llm/index.ts` 使用；`deepseek.ts` 仍是自写
  非流式客户端，不是上游复制。
- `core/session` 已按上游复制，注册 `ctx.sessions`；编译依赖已全部本地化，
  `pnpm typecheck` 通过。它尚未接入 `src/main.ts`，且运行时仍需要提供
  `ctx.typert` 服务的插件。
- `core/session-projection` 已按上游复制，声明 `ctx.sessionProjections`；
  它依赖 `core/session` 和 `zod`，尚未接入 `src/main.ts`，也没有 projection
  定义或调用方。
- `core/session-persistence` 已按上游复制，声明 `ctx.sessionPersistence`；
  它依赖本地 `core/session`、`core/support`，只有抽象接口，没有 JSONL 后端。
- 当前没有独立 `storage` 后端模块。

## 模块说明

- [core/scope](../src/core/scope/README.md)
- [core/session](../src/core/session/README.md)
- [core/session-projection](../src/core/session-projection/README.md)
- [core/session-persistence](../src/core/session-persistence/README.md)
- [core/support](../src/core/support/README.md)
- [core/agent](../src/core/agent/README.md)
- [core/agent-loop](../src/core/agent-loop/README.md)
- [core/llm](../src/core/llm/README.md)
- [core/system-prompt](../src/core/system-prompt/README.md)
- [core/tools](../src/core/tools/README.md)
- [src/tools](../src/tools/README.md)
