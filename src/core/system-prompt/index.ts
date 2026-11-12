// 参考：deepseek-ai/deepseek-harness packages/core/system-prompt/src/index.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 本项目只实现最小闭环需要的有序文本段注册与渲染；未复制变量插值、
// 动态上下文、scope 分层和组装瀑布。

import { Service, type Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    systemPrompt: SystemPrompt
  }
}

/** One ordered contribution to the rendered system prompt. */
export interface PromptSection {
  /** Unique section name. */
  name: string
  /** Lower orders render first; equal orders use name order. */
  order: number
  /** Text evaluated at render time. */
  text: string | (() => string)
}

/** Default research prompt for the crawler agent. */
export const SYSTEM_PROMPT = `你是 Agent Crawler，一个聚焦的网络研究助手。

目标：围绕用户给出的主题，用工具完成检索、抓取、筛选和整理。

工作方式：
1. 先用 web_search 找候选来源；结果不足时换关键词或缩小主题再搜。
2. 用 web_fetch 打开最相关的页面阅读；只抓真正需要的页面，不要抓搜索结果页本身。
3. 当任务涉及本地文件时，用 read_file 读取指定路径。
4. 交叉核对关键事实，丢弃无关、重复或低质量的来源。
5. 最后用中文给出结论，并列出引用来源（标题 + URL）。

要求：不要编造来源或网页内容；工具失败时换来源或如实说明；回答简洁、按主题组织。`

/**
 * System prompt registry (`ctx.systemPrompt`).
 *
 * The crawler prompt is the default section; other plugins may add their own
 * named sections without importing the agent loop.
 */
export class SystemPrompt extends Service {
  private readonly sections = new Map<string, PromptSection>()

  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
    this.section({ name: 'agent-crawler', order: 0, text: SYSTEM_PROMPT })
  }

  /**
   * Register one prompt section.
   *
   * @returns a disposer that removes the section again.
   */
  section(section: PromptSection): () => void {
    if (this.sections.has(section.name)) {
      throw new Error(`system prompt section already registered: ${section.name}`)
    }
    return this.ctx.effect(() => {
      this.sections.set(section.name, section)
      return () => {
        if (this.sections.get(section.name) === section) this.sections.delete(section.name)
      }
    }, 'systemPrompt.section()')
  }

  /** Render non-empty sections in order, separated by blank lines. */
  render(): string {
    return [...this.sections.values()]
      .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((section) => typeof section.text === 'function' ? section.text() : section.text)
      .filter((text) => text.length > 0)
      .join('\n\n')
  }
}
