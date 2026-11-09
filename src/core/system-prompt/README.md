# core/system-prompt

## 职责

保存阶段一的 system prompt 文本，规定研究流程和引用要求。

## 对外接口

- `SYSTEM_PROMPT: string`

## 依赖的本项目模块

- 不 import 任何本项目模块。

## 对照 DeepSeek Harness

- 参考 `packages/core/system-prompt/src/index.ts` 的 prompt 组装和渲染职责。
- 上游提供 `assemble()`、`renderPrompt()` 和可组合的 prompt section；
  本项目没有实现。

## 本项目的适配

- 单个固定字符串，由 `core/agent` 读取并传给 `core/agent-loop`。
- 没有 prompt manager、模板变量或运行时组装。
