import {
  Container,
  Editor,
  Loader,
  Markdown,
  ProcessTerminal,
  Text,
  TUI,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type EditorTheme,
  type MarkdownTheme,
  type SelectListTheme,
} from '@mariozechner/pi-tui'
import type { AgentService } from '../core/agent/index.ts'

const colorEnabled = process.env.NO_COLOR === undefined
const ansi = (code: string, text: string): string => colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text
const purple = (text: string): string => ansi('38;5;141', text)
const green = (text: string): string => ansi('32', text)
const red = (text: string): string => ansi('31', text)
const blue = (text: string): string => ansi('34', text)
const dim = (text: string): string => ansi('2', text)
const bold = (text: string): string => ansi('1', text)
const italic = (text: string): string => ansi('3', text)
const underline = (text: string): string => ansi('4', text)
const strike = (text: string): string => ansi('9', text)

const selectListTheme: SelectListTheme = {
  selectedPrefix: purple,
  selectedText: bold,
  description: dim,
  scrollInfo: dim,
  noMatch: dim,
}

const editorTheme: EditorTheme = {
  borderColor: purple,
  selectList: selectListTheme,
}

const markdownTheme: MarkdownTheme = {
  heading: (text) => bold(purple(text)),
  link: blue,
  linkUrl: dim,
  code: dim,
  codeBlock: (text) => text,
  codeBlockBorder: dim,
  quote: dim,
  quoteBorder: dim,
  hr: dim,
  listBullet: purple,
  bold,
  italic,
  strikethrough: strike,
  underline,
}

const VERSION = '0.1.0'

/** Build a padded line no wider than `width`. */
function fit(text: string, width: number): string {
  return truncateToWidth(text, Math.max(0, width), '', true)
}

/** Render a two-column row inside the TUI content width. */
function columns(left: string, right: string, width: number): string {
  const rightWidth = Math.min(width, Math.max(0, visibleWidth(right)))
  const leftWidth = Math.max(0, width - rightWidth - 1)
  return `${fit(left, leftWidth)} ${fit(right, rightWidth)}`
}

/** Top brand and command panel. */
class HeaderPanel implements Component {
  constructor(
    private readonly provider: string,
    private readonly model: string,
    private readonly cwd: string,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const inner = Math.max(0, width - 2)
    const title = `Agent Crawler v${VERSION}`
    const top = `┌ ${title} ${'─'.repeat(Math.max(0, width - title.length - 4))}┐`
    const bottom = `└${'─'.repeat(inner)}┘`

    if (inner < 52) {
      return [
        top,
        `│ ${fit(`${this.provider} / ${this.model}`, inner - 2)} │`,
        `│ ${fit(this.cwd, inner - 2)} │`,
        bottom,
      ]
    }

    const left = [
      '',
      '  █████╗      Agent Crawler',
      ' ██╔══██╗     Research, fetch, trace',
      ' ███████║',
      ' ██╔══██║',
      ' ╚═╝  ╚═╝',
      '',
      ` ${this.provider} / ${this.model}`,
      ` ${this.cwd}`,
    ]
    const right = [
      '',
      'Welcome',
      'Ask a research topic',
      '───────────────────',
      'Commands',
      '/help',
      '/status',
      '/session',
      '/copy',
      '/exit',
    ]
    const leftWidth = Math.floor(inner * 0.62)
    const rightWidth = Math.max(0, inner - leftWidth - 1)
    const rows = Math.max(left.length, right.length)
    const body: string[] = []
    for (let index = 0; index < rows; index++) {
      body.push(`│${fit(columns(left[index] ?? '', right[index] ?? '', leftWidth + 1 + rightWidth), inner)}│`)
    }
    return [top, ...body, bottom]
  }
}

/** A user prompt rendered as a bordered card. */
class PromptCard implements Component {
  constructor(private readonly text: string) {}

  invalidate(): void {}

  render(width: number): string[] {
    const inner = Math.max(0, width - 2)
    const contentWidth = Math.max(1, inner - 2)
    const body = wrapTextWithAnsi(`> ${this.text}`, contentWidth)
    return [
      `╭${'─'.repeat(inner)}╮`,
      ...body.map((line) => `│ ${fit(line, contentWidth)} │`),
      `│ ${fit(dim('[Copy]'), contentWidth)} │`,
      `╰${'─'.repeat(inner)}╯`,
    ]
  }
}

/** Bottom status bar. */
class StatusBar implements Component {
  private tool = 'tools ready'

  constructor(
    private readonly provider: string,
    private readonly model: string,
  ) {}

  setTool(tool: string): void {
    this.tool = tool
  }

  invalidate(): void {}

  render(width: number): string[] {
    const first = `${process.cwd()}  ·  ${this.tool}`
    const second = `${this.provider} / ${this.model}  ·  tokens —  ·  cost —  ·  Ctrl+D exit`
    return [dim(fit(first, width)), dim(fit(second, width))]
  }
}

/** Open the interactive chat UI and resolve when the user exits. */
export async function runTui(agent: AgentService): Promise<void> {
  const conversation = agent.open()
  const terminal = new ProcessTerminal()
  const tui = new TUI(terminal)
  const editor = new Editor(tui, editorTheme)
  const transcript = new Container()
  const status = new StatusBar(agent.provider, agent.model)

  let running = false
  let closed = false
  let controller: AbortController | undefined
  let resolveDone: (() => void) | undefined

  tui.addChild(new HeaderPanel(agent.provider, agent.model, process.cwd()))
  tui.addChild(new Text(`${green('✓')} New session started`))
  tui.addChild(transcript)
  tui.addChild(editor)
  tui.addChild(status)
  tui.setFocus(editor)

  const finish = (): void => {
    if (closed) return
    closed = true
    controller?.abort()
    conversation.close()
    tui.stop()
    resolveDone?.()
  }

  const addText = (text: string): void => {
    transcript.addChild(new Text(text))
    tui.requestRender()
  }

  const command = (text: string): boolean => {
    if (!text.startsWith('/')) return false
    switch (text) {
      case '/help':
        addText([
          'Commands:',
          '  /help      show this help',
          '  /status    show provider/model and tool status',
          '  /session   show the current session',
          '  /copy      copy is not available in this minimal TUI yet',
          '  /clear     not available yet',
          '  /exit      exit',
        ].join('\n'))
        return true
      case '/status':
        addText(`${bold('status')}  ${agent.provider} / ${agent.model}  ·  ${status.render(80)[0]}`)
        return true
      case '/session':
        addText(`${bold('session')}  current interactive session`)
        return true
      case '/copy':
        addText(dim('copy is not available in this minimal TUI yet'))
        return true
      case '/exit':
        finish()
        return true
      default:
        addText(`${red('unknown command')}  ${text}`)
        return true
    }
  }

  const submit = async (text: string): Promise<void> => {
    const question = text.trim()
    if (closed || running || question.length === 0) return
    if (command(question)) return

    running = true
    editor.disableSubmit = true
    transcript.addChild(new PromptCard(question))
    const loader = new Loader(tui, purple, dim, 'Thinking...')
    transcript.addChild(loader)
    loader.start()
    controller = new AbortController()

    try {
      const answer = await conversation.ask(question, {
        signal: controller.signal,
        onToolCall: (name, args) => {
          status.setTool(name)
          addText(`${green('●')} ${bold(name)} ${dim(args.slice(0, 180))}`)
        },
        onToolResult: (_name, result) => {
          status.setTool('tools ready')
          addText(`  ${dim('⎿')} ${dim(`Done · ${result.length} chars`)}`)
        },
      })
      loader.stop()
      transcript.removeChild(loader)
      transcript.addChild(new Markdown(answer, 1, 1, markdownTheme))
      status.setTool('tools ready')
    } catch (error) {
      loader.stop()
      transcript.removeChild(loader)
      const message = error instanceof Error ? error.message : String(error)
      addText(`${red('error')} ${message}`)
      status.setTool('tools ready')
    } finally {
      running = false
      controller = undefined
      editor.disableSubmit = false
      if (!closed) {
        tui.setFocus(editor)
        tui.requestRender()
      }
    }
  }

  editor.onSubmit = (text) => {
    void submit(text)
  }

  tui.addInputListener((data) => {
    if (matchesKey(data, 'ctrl+d')) {
      finish()
      return
    }
    if (matchesKey(data, 'ctrl+c')) {
      if (running) controller?.abort()
      else finish()
      return
    }
    if (running && matchesKey(data, 'escape')) controller?.abort()
  })

  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  tui.start()
  await done
}
