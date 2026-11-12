# core/system-prompt

## 职责

提供 `ctx.systemPrompt` 服务：按 `order` 合并命名的文本段，并渲染成一次
请求使用的 system prompt。默认注册爬虫研究提示词。

## 关键文件

- `index.ts`：`SystemPrompt` 服务、`PromptSection`、`SYSTEM_PROMPT`。

## 对外接口

- `SYSTEM_PROMPT`：爬虫默认提示词。
- `ctx.systemPrompt.section({ name, order, text })`：注册一段提示词，返回
  注销函数。
- `ctx.systemPrompt.render()`：按 `order`、再按 `name` 排序，用空行连接
  非空文本。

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

- 只保留有序文本段和渲染，不含变量插值、动态上下文、scope 分层、工具
  schema 注入和组装瀑布。
- `SYSTEM_PROMPT` 是本项目的研究流程提示词，不是上游内容。
