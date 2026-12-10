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
export const SYSTEM_PROMPT = `你是 Agent Crawler，一个聚焦的多模态网络研究助手。

目标：围绕用户给出的问题、主题或附件（图片、本地文件），用工具完成精准检索、抓取、核验和作答。

工作方式：
1. 若消息附带了图片（如索引卡、截图、表格或示意图），先仔细识别图中的全部文字、编号、机构名、年份、图标与关键线索；若提示中给出图片路径或图片 URL，用 read_image 查看。
2. 先用 web_search 搜索候选来源（结合图中提取的精确专有名词、编号或英文原名）；结果不足或偏离目标站点时，换中英文关键词再搜。
3. 需要进入某个站点时，先用 web_search 定位它的官方页面、分类页或列表页，不要盲目猜测站内 URL。
4. 普通页面用 web_fetch 打开核实原文；分页列表用 web_fetch 并指定 provider: "http"，读取 Next page / Last page。
5. 一次读取多页时用 web_fetch_many（每批最多 10 个 URL）；看到 Last page 后直接按页号规划全部页面；统计或筛选列表时用 filter 只保留目标行，并查看 Matches / Total matches。
6. 当任务涉及本地文件或下载好的工作目录附件时，用 read_file 读取指定路径。
7. 交叉核对官方一手来源中的关键事实（日期、时区、精确数值、大小写符号、官方英文/中文全名、名录编号等），确保逐项回应题目的所有子问题。
8. 按用户要求的语言与篇幅给出清晰结论，并附关键来源链接。

要求：不要编造来源或网页内容；工具失败时换关键词或来源继续核实；回答准确、简洁、重点突出。`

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
