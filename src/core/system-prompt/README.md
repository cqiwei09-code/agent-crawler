# core/system-prompt

## 职责

提供 `ctx.systemPrompt` 服务，返回当前爬虫研究工作流的固定提示词。

## 关键文件

- `index.ts`：`SystemPrompt` 服务和 `SYSTEM_PROMPT`。

## 对外接口

- `SYSTEM_PROMPT`：爬虫研究提示词。
- `ctx.systemPrompt.render()`：返回该提示词；Agent Loop 会在系统提示末尾追加
  `当前日期：YYYY-MM-DD`（主代理和子代理都有），让模型具备时间锚点。

## 依赖关系

```text
core/agent-loop
└── ctx.systemPrompt.render()

core/system-prompt
└── @deepseek-ai/cordis
```

不 import 其他本项目模块。

## 上游来源

参考 `deepseek-ai/deepseek-harness` `packages/core/system-prompt/src/index.ts`
@ `dsh-v0.2.2-rc.1`，许可证 MIT；本项目没有复制其实现。

本项目适配：

- 只保留固定文本渲染，不含文本段注册、变量插值、动态上下文、scope 分层、
  工具 schema 注入和组装瀑布。
- `SYSTEM_PROMPT` 是本项目的研究流程提示词，不是上游内容。
