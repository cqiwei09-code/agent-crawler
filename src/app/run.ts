import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AgentService, RunOptions } from '../core/agent/index.ts'

/** Progress hooks for a one-shot run; progress stays on stderr. */
export function cliProgress(): RunOptions {
  return {
    onToolCall: (name, args) => {
      process.stderr.write(`[tool] ${name} ${args.slice(0, 200)}\n`)
    },
    onToolResult: (_name, result) => {
      process.stderr.write(`[tool] got ${result.length} chars\n`)
    },
  }
}

/** Run one topic, optionally writing the answer to a report file. */
export async function runTopic(
  agent: AgentService,
  topic: string,
  options: { out?: string; json?: boolean } = {},
): Promise<void> {
  const answer = await agent.run(topic, cliProgress())

  if (options.out !== undefined) {
    await mkdir(dirname(options.out), { recursive: true })
    await writeFile(options.out, `${answer}\n`, 'utf8')
    process.stderr.write(`report: ${options.out}\n`)
  }

  if (options.json === true) {
    process.stdout.write(`${JSON.stringify({ topic, answer })}\n`)
  } else if (options.out === undefined) {
    process.stdout.write(`${answer}\n`)
  }
}
