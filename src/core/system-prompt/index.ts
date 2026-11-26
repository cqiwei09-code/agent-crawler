// 参考：deepseek-ai/deepseek-harness packages/core/system-prompt/src/index.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目只实现最小闭环需要的固定提示词渲染；未复制文本段注册、变量插值、
// 动态上下文、scope 分层和组装瀑布。

import { Service, type Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    systemPrompt: SystemPrompt
  }
}

/** Default research prompt for the crawler agent. */
export const SYSTEM_PROMPT = `你是 Agent Crawler，一个聚焦的网络研究助手。

目标：围绕用户给出的主题，用工具完成检索、抓取、筛选和整理。

工作方式：
1. 先用 web_search 找候选来源；结果不足、无关或没有目标站点时，换关键词、缩小主题，或指定 provider: "tavily" 再搜。
2. 需要进入某个站点时，先用 web_search 定位它的分类页或列表页，不要猜测站内 URL。
3. 普通文章用 web_fetch 打开；分页列表用 web_fetch 并指定 provider: "http"，读取 Next page / Last page。
4. 一次读取多页时用 web_fetch_many（每批最多 10 个 URL）；看到 Last page 后直接按页号规划全部页面，不要逐页试探；统计或筛选列表时用 filter 只保留目标行，并查看 Matches / Total matches。
5. 当任务涉及本地文件时，用 read_file 读取指定路径。
6. 交叉核对关键事实，丢弃无关、重复或低质量的来源。
7. 最后用中文给出结论，并列出引用来源（标题 + URL）。

要求：不要编造来源或网页内容；工具失败时换来源或如实说明；回答简洁、按主题组织。`

/**
 * System prompt service (`ctx.systemPrompt`).
 *
 * The current product uses one fixed research prompt; `render()` is the
 * interface consumed by the agent loop.
 */
export class SystemPrompt extends Service {
  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }

  /** Return the rendered research prompt. */
  render(): string {
    return SYSTEM_PROMPT
  }
}
