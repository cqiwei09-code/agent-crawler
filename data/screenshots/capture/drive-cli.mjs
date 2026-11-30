#!/usr/bin/env node
/**
 * 一次性取证（不属于项目实现）：在真实 PTY（tmux）里执行命令行聊天模式
 * `crawler --no-tui "<topic>"`，把真实终端画面导出为文本帧。
 * 命令行模式：进度（[tool] 行）走 stderr，最终回答走 stdout，全部真实。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const SESSION = 'crawler-cli-capture'
const WIDTH = 140
const HEIGHT = 70
const TOPIC = process.argv[2]
  ?? '请先调用一次 web_search 搜索 "Tavily Extract API documentation"（count 5），再调用一次 web_fetch 抓取最相关页面原文，最后用不超过 8 行中文总结并给出 URL。'

const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' })
const pane = () => tmux('capture-pane', '-p', '-e', '-t', SESSION)

function cleanup() {
  try { tmux('kill-session', '-t', SESSION) } catch {}
}

cleanup()
tmux('new-session', '-d', '-s', SESSION, '-x', String(WIDTH), '-y', String(HEIGHT),
  'cd /root/agent-crawler && exec bash --norc --noprofile -i')
await sleep(800)
tmux('send-keys', '-t', SESSION, '-l', 'export PS1="\\u@\\h:\\w\\$ "')
tmux('send-keys', '-t', SESSION, 'Enter')
await sleep(300)

// 真实敲入命令行聊天命令（不带 --json，让回答直接打印到 stdout）。
const command = `crawler --no-tui '${TOPIC}'`
tmux('send-keys', '-t', SESSION, '-l', command)
await sleep(400)
tmux('send-keys', '-t', SESSION, 'Enter')

const deadline = Date.now() + 180_000
let last = ''
let stableSince = Date.now()
let done = false
while (Date.now() < deadline) {
  await sleep(250)
  const text = pane()
  if (text !== last) { last = text; stableSince = Date.now() }
  // 结束标志：shell 提示符重新出现，且已看到 web_fetch 与最终 URL。
  const lines = last.split('\n').map((l) => l.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim())
  const promptBack = lines.filter((l) => l.length > 0).slice(-1)[0]?.endsWith('$') === true
  if (promptBack && last.includes('web_fetch') && Date.now() - stableSince > 1_500) { done = true; break }
}

writeFileSync('data/screenshots/capture/cli-frame.txt', last, 'utf8')
cleanup()
if (!done) { console.error('timed out'); process.exitCode = 1 }
else console.log('CLI frame captured:', last.length, 'chars')
