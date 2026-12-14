import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AgentService, RunOptions } from '../core/agent/index.ts'
import {
  RunLedger,
  buildTopicPrompt,
  renderRunAppendix,
  resolveDateRange,
} from './report.ts'

/** Options for one non-interactive research run. */
export interface RunTopicOptions {
  out?: string
  json?: boolean
  from?: string
  to?: string
}

/** Progress hooks for a one-shot run; progress stays on stderr while ledger records sources. */
export function cliProgress(ledger?: RunLedger): RunOptions {
  return {
    compactHistory: true,
    onUsage: (usage) => {
      ledger?.recordUsage(usage)
    },
    onToolCall: (name, args, callId) => {
      ledger?.recordToolCall(name, args, callId)
      process.stderr.write(`[tool] ${name} ${args.slice(0, 200)}\n`)
    },
    onToolResult: (name, result, callId) => {
      ledger?.recordToolResult(name, result, callId)
      process.stderr.write(`[tool] got ${result.length} chars\n`)
    },
    onSubagentTool: {
      onCall: (subtask, name, args, callId) => {
        ledger?.recordToolCall(name, args, `${subtask}:${callId}`)
        process.stderr.write(`[subagent ${subtask}] ${name} ${args.slice(0, 160)}\n`)
      },
      onResult: (subtask, name, result, callId) => {
        ledger?.recordToolResult(name, result, `${subtask}:${callId}`)
        process.stderr.write(`[subagent ${subtask}] got ${result.length} chars\n`)
      },
    },
  }
}

/** Run one topic, optionally writing the Markdown report (with source/failure appendix) to a file. */
export async function runTopic(
  agent: AgentService,
  topic: string,
  options: RunTopicOptions = {},
): Promise<void> {
  const range = resolveDateRange(options.from, options.to)
  const ledger = new RunLedger()
  const prompt = buildTopicPrompt(topic, range)
  const answer = await agent.run(prompt, cliProgress(ledger))

  const summary = ledger.summary(topic, range)
  const sources = ledger.sources()
  const failures = ledger.failures()
  const report = `${answer}\n\n${renderRunAppendix(summary, sources, failures)}`

  if (options.out !== undefined) {
    await mkdir(dirname(options.out), { recursive: true })
    await writeFile(options.out, `${report}\n`, 'utf8')
    process.stderr.write(`report: ${options.out}\n`)
  }

  if (options.json === true) {
    process.stdout.write(`${JSON.stringify({ topic, range, answer, summary, sources, failures })}\n`)
  } else if (options.out === undefined) {
    process.stdout.write(`${report}\n`)
  }
}
