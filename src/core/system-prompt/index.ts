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
4. 独立子任务分拆：涉及多个独立目标或子问题时，可用 research_subtasks 分拆查证，收到提纯证据与来源后直接整合，不重复抓取。
5. 一手溯源与口径核对：优先核对一手原始出处（区分原创与二级转述，聚合页/多答主页面严格核对作者归属，勿张冠李戴）；若全量排序/榜单页受限无法访问，切勿把零散抽样到的个别条目直接当作全量极值，应结合公开核心定位与多数高互动证据综合判断；数值、日期、单位、大小写与原文保持一致。
6. 结论先行、及时收口：核心一手证据已核实齐备时立即作答，不要重复验证；首句直接给出最终答案，依据、口径与来源链接放在后文；严禁编造，确实缺乏可靠公开资料时如实说明。`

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
