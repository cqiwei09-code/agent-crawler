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
└── @deepseek-ai/dsh-llm          （缺失）
src/core/session/types.ts       → src/core/support/brand.ts,
                                  src/core/support/values.ts,
                                  src/core/support/typert-protocol.ts,
                                  dsh-llm（缺失）
src/core/session/repair.ts      → src/core/support/brand.ts,
                                  src/core/support/values.ts, dsh-llm（缺失）,
                                  ./types.ts
src/core/session/request-header.ts → @deepseek-ai/dsh-llm（缺失）, ./types.ts
src/core/session/surface.ts     → @deepseek-ai/dsh-llm（缺失）, ./types.ts,
                                  ./known-event-types.ts
src/core/session/tool-history.ts → src/core/support/values.ts,
                                  @deepseek-ai/dsh-llm（缺失）, ./types.ts
src/core/session/fork.ts        → ./repair.ts, ./types.ts
src/core/session/preparation.ts → ./index.ts
src/core/session/seq-ranges.ts  → ./types.ts

src/core/support/brand.ts
└── 无 import（纯类型与函数）
src/core/support/values.ts
└── 无 import（仅用 JavaScript 内置对象）
src/core/support/typert-protocol.ts
└── 无 import（仅类型声明与模块增强）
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
src/core/session（只复制了源码，未在 main.ts 注册，也没有调用方）
```

## 结论

- `core/agent` 依赖 `core/agent-loop`；反过来不成立。
- `core/agent-loop` 不 import `core/agent`，也不 import `core/system-prompt`；
  prompt 由调用方作为字符串传入。
- `core/llm` 和 `core/system-prompt` 是叶子模块，不 import 其他本项目模块。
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
- `core/session` 已按上游复制，注册 `ctx.sessions`；但它尚未接入
  `src/main.ts`，且仍依赖一个缺失的上游模块 `dsh-llm`，当前
  `pnpm typecheck` 会失败。
- 当前没有 `storage` 等模块。

## 模块说明

- [core/scope](../src/core/scope/README.md)
- [core/session](../src/core/session/README.md)
- [core/support](../src/core/support/README.md)
- [core/agent](../src/core/agent/README.md)
- [core/agent-loop](../src/core/agent-loop/README.md)
- [core/llm](../src/core/llm/README.md)
- [core/system-prompt](../src/core/system-prompt/README.md)
- [core/tools](../src/core/tools/README.md)
- [src/tools](../src/tools/README.md)
