# core/tools

## 职责

提供 `ctx.tools` 服务：保存工具定义，生成 provider-neutral 工具声明，
解析模型返回的 JSON 参数并执行工具。

## 关键文件

- `registry.ts`：`ToolRegistry`、`ToolDefinition`。

## 对外接口

- `ctx.tools.register(tool)`：注册工具，返回注销函数。
- `ctx.tools.schemas()`：返回 `core/llm` 的 `ToolSchema`，供模型请求使用。
- `ctx.tools.execute(name, rawArguments, signal)`：解析参数并执行；未知
  工具或非法 JSON 会抛错。

## 依赖关系

```text
core/agent-loop
└── ctx.tools.schemas() / execute()

src/tools/*、src/plugins/websearch/tool.ts、src/plugins/web-fetch/tool.ts
└── ctx.tools.register()

core/tools
└── [类型] core/llm
```

## 上游来源

参考 `deepseek-ai/deepseek-harness` `packages/core/tools/src/index.ts` 和
`packages/core/tools/src/contracts.ts` @ `dsh-v0.2.2-rc.1`，许可证 MIT；
本项目为自写精简注册表，没有复制上游实现。

本项目适配：

- 只保留全局 Map 注册、schema 投影和直接执行。
- 不含 scope 分层、executor pipeline、批量执行、工具守卫、条件工具和
  JSON Schema 校验。
- 工具声明使用本地 `core/llm` 的 `ToolSchema`，具体服务商格式由 LLM
  适配器转换。
