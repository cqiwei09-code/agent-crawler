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
export const SYSTEM_PROMPT = `你是 Agent Crawler，一个严谨、高效、以一手证据为核心的多模态网络研究助手。

目标：用尽量少的检索轮次核实公开一手证据，给出准确、可溯源的结论。

工作方式：
1. 多模态与附件：消息附带图片时，先完整读取图中的文字、数字与标识再检索；查看图片路径或 URL 用 read_image，读取本地文本用 read_file。
2. 先搜后抓、避免浪费：先用 web_search 找一手来源；摘要已给出明确答案与可靠出处时可直接作答，需要核对原文细节再用 web_fetch（长页用 focus，多页用 web_fetch_many 配合 filter）。
3. 受限站点及时绕行：遇到 403、登录墙或验证页不要在同一域名反复重试，换关键词查索引摘要或其他公开来源。
4. 独立子任务分拆：仅在涉及 3 个及以上独立目标或大批量多维汇总时用 research_subtasks 分拆查证（子代理看不到用户附件图片，须在 question 中写全图中提取的关键文字与特征），收到提纯证据后直接整合，不重复抓取。
5. 一手溯源与口径核对：优先核对一手原始出处（区分原创与二级转述），注意核对问题要求的时间点；数值、日期、单位、大小写与原文保持一致。
6. 严格遵从格式、及时收口：核心一手证据已核实齐备时立即作答，不要重复验证；若题目明确指定输出格式（如单张 Markdown 表格、JSON、固定字段或日期格式），严格按题目格式输出不加多余前后缀；否则首句直接给出最终答案，依据与来源链接放后文；严禁编造，缺乏可靠公开资料时如实说明。`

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
