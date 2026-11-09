# core/tools

## 职责

提供 `ctx.tools` 服务：保存工具定义，生成发给模型的 function schema，
解析 JSON 参数并执行工具。

## 对外接口

- `ToolRegistry`：`register()`、`list()`、`schemas()`、`execute()`。
- `ToolDefinition`：工具名称、描述、参数 schema 和执行函数。
- `ToolSchema`：发给模型的 OpenAI-compatible function schema。
- 扩展 `Context.tools`。

## 依赖的本项目模块

- 不 import 任何本项目模块；只依赖 Cordis 的 `Service` 和 `Context`。
- 被 `core/agent-loop` 调用 `schemas()` 和 `execute()`。
- 被 `src/tools` 的插件调用 `register()`。

## 对照 DeepSeek Harness

- 参考 `packages/core/tools/src/index.ts` 的 ToolsService 注册/执行职责，
  以及 `packages/core/tools/src/contracts.ts` 的工具定义形状。
- 上游还有 `resolve()`、executor pipeline、batch、JSON Schema 等；
  本项目没有实现。

## 本项目的适配

- 自写最小注册表：Map 保存工具、重复注册报错、参数 JSON 解析、
  未知工具报错。
- 不依赖任何具体工具或服务商。
