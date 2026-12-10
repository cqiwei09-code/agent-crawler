import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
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
import type { TokenUsage } from '../core/llm/index.ts'
import { admitEncodedImages, detectImage } from '../plugins/attachment/index.ts'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '../plugins/attachment/index.ts'
import type { WebSearchService } from '../plugins/websearch/service.ts'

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
const COMMANDS = ['/help', '/status', '/session', '/model', '/image', '/copy', '/clear', '/exit']

/** Shorten the working directory under the user's home directory. */
function displayPath(cwd: string): string {
  const home = process.env.HOME
  if (!home) return cwd
  if (cwd === home) return '~'
  return cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd
}

/** Best-effort git branch for the status bar. */
function gitBranch(cwd: string): string {
  try {
    const branch = execFileSync('git', ['branch', '--show-current'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return branch || 'detached'
  } catch {
    return '—'
  }
}

/** Compact duration for completed tool calls. */
function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`
  return `${(ms / 1_000).toFixed(1)}s`
}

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
    const top = `┌ ${bold(purple(title))} ${'─'.repeat(Math.max(0, width - visibleWidth(title) - 4))}┐`
    const bottom = dim(`└${'─'.repeat(inner)}┘`)

    if (inner < 64) {
      return [
        top,
        `│ ${fit(`${this.provider} / ${this.model}`, inner - 2)} │`,
        `│ ${fit(dim(displayPath(this.cwd)), inner - 2)} │`,
        bottom,
      ]
    }

    const mark = [
      '  █████╗',
      ' ██╔══██╗',
      ' ███████║',
      ' ██╔══██║',
      ' ╚═╝  ╚═╝',
    ].map(purple)
    const left = [
      '',
      `${mark[0]}      ${bold('Agent Crawler')}`,
      `${mark[1]}     ${dim('Research, fetch, trace')}`,
      mark[2],
      mark[3],
      mark[4],
      '',
      ` ${dim(`${this.provider} / ${this.model}`)}`,
      ` ${dim(displayPath(this.cwd))}`,
    ]
    const right = [
      '',
      bold('Welcome'),
      dim('Ask a research topic'),
      dim('───────────────────'),
      bold('Commands'),
      ...COMMANDS.map(dim),
    ]
    const contentWidth = Math.max(0, inner - 1)
    const rows = Math.max(left.length, right.length)
    const body: string[] = []
    for (let index = 0; index < rows; index++) {
      const row = columns(left[index] ?? '', right[index] ?? '', contentWidth)
      body.push(`│${fit(row, contentWidth)} │`)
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
    const wrapped = wrapTextWithAnsi(this.text, Math.max(1, contentWidth - 2))
    const body = wrapped.map((line, index) => `${index === 0 ? '> ' : '  '}${line}`)
    const label = ' you '
    const top = `╭─${dim(label)}${'─'.repeat(Math.max(0, width - 3 - label.length))}╮`
    return [
      top,
      ...body.map((line) => `│ ${fit(line, contentWidth)} │`),
      `╰${'─'.repeat(inner)}╯`,
    ]
  }
}

/** One tool call, with an in-place running/done state. */
class ToolCallRow implements Component {
  private state: 'running' | 'done' | 'failed' = 'running'
  private detail = 'Running...'
  private readonly startedAt = performance.now()

  constructor(
    private readonly name: string,
    private readonly args: string,
  ) {}

  invalidate(): void {}

  complete(result: string): void {
    const elapsed = ` · ${formatDuration(performance.now() - this.startedAt)}`
    if (result.startsWith('Tool error:')) {
      this.state = 'failed'
      this.detail = `Failed · ${result.replace(/^Tool error:\s*/, '').trim()}${elapsed}`
    } else {
      this.state = 'done'
      this.detail = `Done · ${result.length} chars${elapsed}`
    }
  }

  render(width: number): string[] {
    const dot = this.state === 'failed' ? red('●') : this.state === 'done' ? green('●') : purple('●')
    const args = this.args.replace(/\s+/g, ' ').trim()
    const first = `${dot} ${bold(this.name)}${args.length === 0 ? '' : ` ${dim(args)}`}`
    const detail = this.state === 'failed' ? red(this.detail) : dim(this.detail)
    return [
      fit(first, width),
      fit(`  ${dim('⎿')} ${detail}`, width),
    ]
  }
}

/** Format a token counter compactly (for example `12.4k`). */
function formatTokens(count: number): string {
  if (count < 1_000) return String(count)
  return `${(count / 1_000).toFixed(1)}k`
}

/** Bottom status bar. */
class StatusBar implements Component {
  private tool = 'tools ready'
  private readonly branch: string
  private totalTokens = 0
  private inputTokens = 0
  private cacheReadTokens = 0
  private rounds = 0

  constructor(
    private readonly provider: string,
    private readonly model: string,
    private readonly cwd: string,
  ) {
    this.branch = gitBranch(cwd)
  }

  setTool(tool: string): void {
    this.tool = tool
  }

  recordUsage(usage: TokenUsage): void {
    this.rounds++
    const cached = usage.cacheReadTokens ?? 0
    this.inputTokens += usage.inputTokens + cached
    this.cacheReadTokens += cached
    this.totalTokens += usage.totalTokens ?? (usage.inputTokens + usage.outputTokens + cached)
  }

  resetUsage(): void {
    this.totalTokens = 0
    this.inputTokens = 0
    this.cacheReadTokens = 0
    this.rounds = 0
  }

  summary(): string {
    const tokens = this.totalTokens === 0 ? 'tokens —' : `tokens ${formatTokens(this.totalTokens)}`
    return `${this.provider} / ${this.model}  ·  ${this.branch}  ·  ${tokens}  ·  ${this.tool}`
  }

  invalidate(): void {}

  render(width: number): string[] {
    const first = `${displayPath(this.cwd)}  ·  ${this.branch}  ·  ${this.tool}`
    const tokens = this.totalTokens === 0 ? '—' : formatTokens(this.totalTokens)
    const cache = this.inputTokens === 0
      ? '—'
      : `${Math.round((this.cacheReadTokens / this.inputTokens) * 100)}%`
    const rounds = this.rounds === 0 ? '—' : String(this.rounds)
    const second = `${this.provider} / ${this.model}  ·  tokens ${tokens}  ·  cache ${cache}  ·  rounds ${rounds}  ·  Ctrl+D exit`
    return [dim(fit(first, width)), dim(fit(second, width))]
  }
}

/** Provider counters for one category, or every category when omitted. */
function formatSearchStats(search: WebSearchService): string {
  const categories = ['academic', 'news', 'code', 'product', 'general']
  const lines: string[] = []
  for (const category of categories) {
    const rows = search.statsFor(category)
    if (rows.length === 0) continue
    const parts = rows.map(({ provider, calls, rate }) => {
      return `${provider} ${Math.round(rate * 100)}% (${calls})`
    })
    lines.push(`  ${category.padEnd(9)} ${parts.join(' · ')}`)
  }
  return lines.length === 0 ? '  no calls recorded yet' : lines.join('\n')
}

/**
 * Extract an image from an iTerm2 or Kitty paste sequence.
 *
 * iTerm2: OSC 1337 ; File=... : <base64> BEL
 * Kitty:  APC G f=100,a=T ; <base64> ESC \\  (or chunked with m=1)
 *
 * Returns undefined for any other input so normal key handling continues.
 */
export function imageFromOsc(data: string): { mediaType: ImageMediaType; data: string } | undefined {
  // iTerm2 inline image: ESC ] 1337 ; File=<args> : <base64> (BEL or ST)
  const iterm = /\x1b\]1337;File=([^:]*):([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/.exec(data)
  if (iterm !== null) {
    const args = iterm[1] ?? ''
    const base64 = iterm[2] ?? ''
    const nameMatch = /name=([^;]+)/.exec(args)
    const declared = nameMatch === null ? '' : Buffer.from(nameMatch[1] ?? '', 'base64').toString('utf8')
    const mediaType = mediaTypeOfImage(declared) ?? sniffImageBase64(base64)
    if (mediaType !== undefined) return { mediaType, data: base64 }
  }

  // Kitty graphics protocol: ESC _ G <key=value;...> ; <base64> ESC \
  const kitty = /\x1b_G([^;]*);([A-Za-z0-9+/=]+)\x1b\\/.exec(data)
  if (kitty !== null) {
    const base64 = kitty[2] ?? ''
    const mediaType = sniffImageBase64(base64)
    if (mediaType !== undefined) return { mediaType, data: base64 }
  }
  return undefined
}

/** Guess a media type from the first bytes of a base64 payload. */
function sniffImageBase64(base64: string): ImageMediaType | undefined {
  if (base64.startsWith('iVBORw0KGgo')) return 'image/png'
  if (base64.startsWith('/9j/')) return 'image/jpeg'
  if (base64.startsWith('UklGR')) return 'image/webp'
  if (base64.startsWith('R0lGOD')) return 'image/gif'
  return undefined
}

/**
 * Recognize a prompt that is just an image path or URL.
 *
 * Handles the forms terminals produce when a file is dragged in: a plain path,
 * a quoted path, a `file://` URL, or a URL ending in an image extension.
 */
export function imageTargetFromText(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  // Slash commands are never bare image paths; /image takes its own argument.
  // An absolute path such as /root/x.png is not a command.
  if (/^\/(help|status|session|model|copy|clear|exit|image)\b/.test(trimmed)) return undefined
  const unquoted = (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ? trimmed.slice(1, -1)
    : trimmed
  const isUrl = /^https?:\/\//i.test(unquoted)
  const isFileUrl = unquoted.startsWith('file://')
  const hasNewline = unquoted.includes('\n')
  if (hasNewline) return undefined
  // A path needs a separator so a bare word like "x.png" is not treated as a
  // file, while relative paths such as "data/x.png" still are.
  const looksLikePath = unquoted.includes('/') || unquoted.includes('\\')
  if (!isUrl && !isFileUrl && !looksLikePath) {
    return undefined
  }
  return mediaTypeOfImage(unquoted) === undefined ? undefined : unquoted
}

/** Prefix a prompt with the count of queued images. */
function imagesPreview(question: string, images: readonly ImageAttachmentRef[]): string {
  return images.length === 0
    ? question
    : `[${images.length} image(s)] ${question}`
}

/** Largest image the TUI will load, matching the tool's download cap. */
const MAX_TUI_IMAGE_BYTES = 20 * 1024 * 1024

/**
 * Clean a dropped path.
 *
 * Terminals insert different forms when a file is dragged in: `file:///abs`,
 * quoted paths, or paths with escaped spaces. This normalizes all of them.
 */
export function normalizeImageTarget(raw: string): string {
  let value = raw.trim()
  // Strip one layer of matching quotes.
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1)
  }
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value)
    } catch {
      value = value.slice('file://'.length)
    }
  }
  // Terminals escape spaces in dropped paths as "\ ".
  return value.replace(/\\ /g, ' ')
}

/** Media type from a path or URL extension, or undefined when unsupported. */
function mediaTypeOfImage(target: string): ImageMediaType | undefined {
  const lower = target.toLowerCase().split(/[?#]/, 1)[0] ?? target.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return undefined
}

/**
 * Load one image through the attachment seam.
 *
 * Accepts a local path (including dragged-in `file://` forms) or an http(s)
 * URL, falling back to byte-level format detection when a URL lacks an
 * extension.
 */
async function queueImage(target: string, attachments: AttachmentStore): Promise<ImageAttachmentRef> {
  const { readFile, stat } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const cleaned = normalizeImageTarget(target)

  let data: Buffer
  let name = cleaned
  if (/^https?:\/\//i.test(cleaned)) {
    const response = await fetch(cleaned, {
      redirect: 'follow',
      headers: { 'user-agent': 'AgentCrawler/0.1' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (declared > MAX_TUI_IMAGE_BYTES) throw new Error(`image is too large: ${cleaned}`)
    data = Buffer.from(await response.arrayBuffer())
    if (data.byteLength > MAX_TUI_IMAGE_BYTES) throw new Error(`image is too large: ${cleaned}`)
    name = new URL(cleaned).pathname
  } else {
    const absolute = resolve(process.cwd(), cleaned)
    const info = await stat(absolute)
    if (!info.isFile()) throw new Error(`not a file: ${cleaned}`)
    if (info.size > MAX_TUI_IMAGE_BYTES) throw new Error(`image is too large (${info.size} bytes)`)
    data = await readFile(absolute)
  }

  let mediaType = mediaTypeOfImage(name) ?? mediaTypeOfImage(cleaned)
  if (mediaType === undefined) {
    try {
      mediaType = (await detectImage(data)).mediaType
    } catch {
      throw new Error('expected .png/.jpg/.jpeg/.webp/.gif')
    }
  }

  return attachments.saveImageValidated({
    data: new Uint8Array(data),
    mediaType,
    name: cleaned,
  })
}

/** Open the interactive chat UI and resolve when the user exits. */
export async function runTui(
  agent: AgentService,
  search?: WebSearchService,
  attachments?: AttachmentStore,
): Promise<void> {
  const conversation = agent.open()
  const terminal = new ProcessTerminal()
  const tui = new TUI(terminal)
  const editor = new Editor(tui, editorTheme)
  const transcript = new Container()
  const status = new StatusBar(agent.provider, agent.model, process.cwd())

  let running = false
  let closed = false
  /** Images queued for the next prompt; sent with it, then cleared. */
  let pendingImages: ImageAttachmentRef[] = []
  let controller: AbortController | undefined
  let resolveDone: (() => void) | undefined
  let lastAnswer = ''

  tui.addChild(new HeaderPanel(agent.provider, agent.model, process.cwd()))
  tui.addChild(new Text(`${green('✓')} ${dim('New session started')}`))
  tui.addChild(transcript)
  tui.addChild(new Text(dim('  Enter send  ·  Shift+Enter newline  ·  /help commands')))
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

  const copyToClipboard = (text: string): void => {
    const encoded = Buffer.from(text, 'utf8').toString('base64')
    terminal.write(`\x1b]52;c;${encoded}\x07`)
  }

  const command = (text: string): boolean => {
    if (!text.startsWith('/')) return false
    // /image takes an argument; every other command is a bare word.
    const head = text.split(/\s+/, 1)[0] ?? text
    switch (head) {
      case '/help':
        addText([
          'Commands:',
          '  /help      show this help',
          '  /status    show provider/model and tool status',
          '  /session   show the current session',
          '  /model     show the current provider/model',
          '  /image     queue a local image or URL for the next prompt (/image <path|url>)',
          '  /copy      copy the latest assistant answer',
          '  /clear     clear the transcript',
          '  /exit      exit',
          '',
          'Keys: Enter send · Shift+Enter newline · Ctrl+D exit',
        ].join('\n'))
        return true
      case '/status':
        addText(`${bold('status')}  ${status.summary()}`)
        if (search !== undefined) addText(`${bold('search stats')}\n${formatSearchStats(search)}`)
        return true
      case '/session':
        addText(`${bold('session')}  interactive  ·  ${agent.provider} / ${agent.model}  ·  ${displayPath(process.cwd())}`)
        return true
      case '/model':
        addText(`${bold('model')}  ${agent.provider} / ${agent.model}`)
        return true
      case '/image': {
        const target = text.slice('/image'.length).trim()
        if (target === '') {
          addText(dim('usage: /image <path|url>  (drag a file in, or paste a path)'))
          return true
        }
        if (attachments === undefined) {
          addText(`${red('error')} attachments are not mounted`)
          return true
        }
        void queueImage(target, attachments).then((ref) => {
          pendingImages.push(ref)
          addText(`${green('✓')} queued ${ref.name ?? target} (${ref.width}x${ref.height}) — ${pendingImages.length} image(s) for the next prompt`)
        }).catch((error: unknown) => {
          addText(`${red('error')} ${error instanceof Error ? error.message : String(error)}`)
        })
        return true
      }
      case '/copy':
        if (lastAnswer.length === 0) {
          addText(dim('nothing to copy yet'))
        } else {
          copyToClipboard(lastAnswer)
          addText(dim('copied latest answer to clipboard'))
        }
        return true
      case '/clear':
        transcript.clear()
        lastAnswer = ''
        status.resetUsage()
        status.setTool('tools ready')
        tui.requestRender()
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
    const images = pendingImages
    pendingImages = []
    transcript.addChild(new PromptCard(imagesPreview(question, images)))
    const loader = new Loader(tui, purple, dim, 'Thinking...')
    transcript.addChild(loader)
    loader.start()
    controller = new AbortController()
    const activeTools = new Map<string, ToolCallRow>()

    const keepLoaderAtBottom = (): void => {
      transcript.removeChild(loader)
      transcript.addChild(loader)
      tui.requestRender()
    }

    try {
      const answer = await conversation.ask(question, {
        signal: controller.signal,
        images,
        onUsage: (usage) => {
          status.recordUsage(usage)
          tui.requestRender()
        },
        onToolCall: (name, args, callId) => {
          status.setTool(name)
          const row = new ToolCallRow(name, args)
          activeTools.set(callId, row)
          transcript.addChild(row)
          keepLoaderAtBottom()
        },
        onToolResult: (_name, result, callId) => {
          const row = activeTools.get(callId)
          activeTools.delete(callId)
          if (activeTools.size === 0) status.setTool('tools ready')
          row?.complete(result)
          tui.requestRender()
        },
      })
      loader.stop()
      transcript.removeChild(loader)
      lastAnswer = answer
      transcript.addChild(new Markdown(answer, 1, 1, markdownTheme))
      status.setTool('tools ready')
    } catch (error) {
      loader.stop()
      transcript.removeChild(loader)
      const message = error instanceof Error ? error.message : String(error)
      for (const row of activeTools.values()) {
        row.complete(`Tool error: ${message}`)
      }
      activeTools.clear()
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
    // A dragged file arrives as a bare path or file:// URL. Turn it into an
    // /image command so dragging is enough; a prompt may still follow it.
    const asImage = imageTargetFromText(text)
    if (asImage !== undefined) {
      void command(`/image ${asImage}`)
      editor.setText('')
      tui.requestRender()
      return
    }
    void submit(text)
  }

  tui.addInputListener((data) => {
    // iTerm2 and Kitty paste images as OSC sequences. The editor drops their
    // binary payload, so intercept them here and queue the image instead.
    const pasted = imageFromOsc(data)
    if (pasted !== undefined) {
      if (attachments === undefined) {
        addText(`${red('error')} attachments are not mounted`)
        return
      }
      void admitEncodedImages(attachments, [{
        mediaType: pasted.mediaType,
        data: pasted.data,
        name: 'pasted-image',
      }]).then(([ref]) => {
        if (ref === undefined) return
        pendingImages.push(ref)
        addText(`${green('✓')} queued pasted image (${ref.width}x${ref.height}) — ${pendingImages.length} image(s) for the next prompt`)
        tui.requestRender()
      }).catch((error: unknown) => {
        addText(`${red('error')} ${error instanceof Error ? error.message : String(error)}`)
        tui.requestRender()
      })
      return
    }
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
