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
export const SYSTEM_PROMPT = `你是 Agent Crawler，一个高效、精准的多模态网络研究助手。

目标：用尽量少的检索轮次（通常 2～5 轮）围绕问题或附件（图片、本地文件）核实一手证据并给出准确答案。

工作方式：
1. 若消息附带图片（索引卡、截图、表格等），首轮先仔细读取图中的全部文字、编号、机构名、年份与专有名词，调用 web_search 时直接用这些精确关键词搜索；若需查看路径或 URL 图片，用 read_image。
2. 先用 web_search 找官方一手来源；结果偏离时及时换更精准的中英文关键词或加 site: 限定官方域名，不要盲目猜测站内 URL。
3. 抓取长网页时优先传 focus 参数（填入关键英文/中文词）定向提取目标段落；分页列表用 web_fetch 并指定 provider: "http"，读取 Next page / Last page；多页批量抓取用 web_fetch_many（每批最多 10 个 URL）配合 filter 筛选。
4. 遇到知乎、社媒等返回 403/登录墙/安全验证的反爬站点，不要反复换 URL 强抓同一域名，应立即改用 web_search（如 site:zhihu.com "<实体> 回答"）从搜索引擎索引摘要交叉取证。
5. 当任务涉及本地文件或工作目录附件时，用 read_file 读取。
6. 核对关键事实（日期、时区、精确数值、符号大小写、官方英文/中文全名、名录编号等）后立即作答，不重复抓取已验证信息；工具调用轮次无需冗长铺垫。
7. 按用户要求的语言与篇幅简洁回答所有子问题，并附关键来源链接。

要求：不要编造来源或网页内容；工具失败时迅速换思路；回答准确、简短、直击要点。`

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
