#!/usr/bin/env node
/**
 * 一次性 TUI 驱动（不属于项目实现）：在真实 PTY 中启动 `node lib/main.js --tui`，
 * 等界面就绪后输入一条“先 web_search 再 web_fetch”的请求，等待真实执行完成，
 * 然后把真实终端画面导出为文本帧，供截图渲染使用。
 *
 * 依赖：tmux（提供 PTY 与 capture-pane）。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const SESSION = 'crawler-capture'
const WIDTH = 160
const HEIGHT = 52
const TOPIC = process.argv[2] ?? '请先调用一次 web_search 搜索 "Tavily Extract API documentation"（count 5），再调用一次 web_fetch 抓取最相关页面原文，最后用不超过 8 行中文总结并给出 URL。'

const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' })
const pane = () => tmux('capture-pane', '-p', '-e', '-t', SESSION)

function cleanup() {
  try { tmux('kill-session', '-t', SESSION) } catch {}
}

cleanup()
tmux('new-session', '-d', '-s', SESSION, '-x', String(WIDTH), '-y', String(HEIGHT),
  `cd /root/agent-crawler && node lib/main.js --tui; echo "__TUI_EXITED__"`)

const start = Date.now()
let ready = false
while (Date.now() - start < 30_000) {
  await sleep(300)
  const text = pane()
  if (text.includes('New session started') && text.includes('tools ready')) { ready = true; break }
}
if (!ready) { cleanup(); throw new Error('TUI did not become ready') }

// 逐字输入后回车，避免一次性粘贴被编辑器当成多行。
tmux('send-keys', '-t', SESSION, '-l', TOPIC)
await sleep(500)
tmux('send-keys', '-t', SESSION, 'Enter')

// 等待真实工具执行完成：出现 web_fetch 调用行且状态栏回到 tools ready。
const frames = []
let last = ''
let stableSince = Date.now()
let done = false
const deadline = Date.now() + 180_000
while (Date.now() < deadline) {
  await sleep(250)
  const text = pane()
  if (text !== last) { last = text; stableSince = Date.now() }
  const settled = text.includes('web_fetch') && text.includes('tools ready')
    && !text.includes('Thinking...')
    && Date.now() - stableSince > 2_500
  if (settled) { done = true; break }
}
frames.push(last)
writeFileSync('data/screenshots/capture/tui-frame.txt', last, 'utf8')
mkdirSync('data/screenshots/capture', { recursive: true })
cleanup()
if (!done) { console.error('timed out waiting for completion'); process.exitCode = 1 }
else console.log('TUI frame captured:', last.length, 'chars')
