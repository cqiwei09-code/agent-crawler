# Agent Crawler — 协作说明

一个精简的 Cordis 插件工作区。优先新增插件，其次才新增目录或包；只有出现
真实复用需求时才增加抽象。

## 工作约定

- 改动前先创建 Git commit 检查点，保证可以回退。
- 中文表达简洁清楚。
- 代码改动必须同步更新相关文档和配置，并检查整体一致性；不要只改局部
  而忽视整体合理性。
- 代码风格参考 DeepSeek Harness：Cordis 插件/服务/effect、`inject`、
  明确类型和小模块；不照搬大型 monorepo。
- Python 统一用 `uv sync` 管理依赖，不使用 `pip install` 或手工 venv。

## Ponytail（控制代码规模）

本项目遵循 [Ponytail](https://github.com/dietrichgebert/ponytail) 的精简编码约定，目标是让初学者能理解和维护。

- 动手前先读相关现有代码，优先复用已有的函数、插件和模式。
- 只实现当前需求所必需的内容，不加没人要求的功能、选项或“以后可能用”的代码。
- 避免提前抽象和无必要依赖；几行能解决的事不新增包，删除优于新增。
- 必要的输入校验、错误处理、安全处理和小型验证不能为了少写代码而省略。
- 有意的简化用 `shortcut: <限制>, <何时升级>` 注释标出。

## 规则

- **插件优先，不造框架。** 新能力以 Cordis 插件接入；清理逻辑使用
  `ctx.effect()`。
- **工具自己管理服务商。** Agent 只依赖 `ctx.tools`；Tavily、Serper、HTTP 客户端
  等具体实现留在对应工具插件内。
- **组合声明和实现分离。** `main.ts` 加载宿主服务；能力插件由
  `src/core/preset/standard.yml` 声明，`src/app/preset-resolver.ts` 负责模块映射。
  新增能力时先加插件，再在 preset 中声明。
- **避免提前抽象。** 当前已接入的服务边界是 `ctx.llm`、`ctx.sessions`、
  `ctx.systemPrompt`、`ctx.tools`、`ctx.agentLoop` 和 `ctx.agent`；不要在
  没有确认需求时提前加入 storage、多模型路由等层。
- **Core 按确认范围参考或复制。** `src/core` 的分层参考 DeepSeek Harness；
  按用户确认的范围可以参考或复制上游代码。复制或改编的文件必须标明上游
  来源路径、版本（如 `dsh-v0.2.2-rc.1`）和许可证（如 MIT），并保留上游
  来源标记；不要声称使用了完整的 Harness Core。
- **一次只做一个范围。** 改动限制在当前工具和循环内；新增能力前先确认。

## 命令

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm dev "<topic>"
crawler "<topic>"      # 编译后运行；首次执行 npm link 注册全局命令
pnpm test
```

## 目录

`src/main.ts` 加载宿主服务、挂载 preset 和模式分发；`src/app` 放 CLI、TUI、
preset loader/resolver 和一次性任务输出；`src/core` 放 scope、session、
support、Agent、turn loop、LLM 协议/客户端、system prompt、工具注册表和通用
preset registry；`src/plugins/providers` 放具体模型 provider；
`src/plugins/tool-memory` 放通用工具经验沉淀插件；`src/plugins/websearch`
放搜索 seam、DeepSeek/Tavily/Serper provider 和 `web_search` 工具；
`src/plugins/web-fetch` 放抓取 seam、DeepSeek Fetch/Tavily Extract/Serper
Scrape/HTTP provider 和 `web_fetch` / `web_fetch_many` 工具；
`src/tools` 放其余具体工具插件
（`read-file`）；
`src/core/preset/standard.yml` 放 YAML 插件组合；`docs/` 放 Cordis 教程、
preset、模块依赖图、产品需求、Web Search/Fetch 设计和 tool-memory 设计。
根目录 `test/` 放 Agent Loop、preset、provider、tool-memory、websearch 和
web-fetch 测试。
