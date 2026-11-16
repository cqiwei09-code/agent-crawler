import { parseArgs } from 'node:util'

/** Parsed command-line options for the app entry point. */
export interface CliOptions {
  readonly tui: boolean
  readonly noTui: boolean
  readonly topic: string | undefined
  readonly out: string | undefined
  readonly json: boolean
  readonly help: boolean
}

/**
 * Parse the small CLI surface without adding a command-line dependency.
 * Positionals are joined so an unquoted topic can still work.
 */
export function parseCli(argv: readonly string[]): CliOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      tui: { type: 'boolean' },
      'no-tui': { type: 'boolean' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })

  const tui = values.tui === true
  const noTui = values['no-tui'] === true
  if (tui && noTui) throw new Error('--tui and --no-tui cannot be used together')

  return {
    tui,
    noTui,
    topic: positionals.join(' ').trim() || undefined,
    out: values.out,
    json: values.json === true,
    help: values.help === true,
  }
}

/** Print the supported CLI usage. */
export function usage(): string {
  return `Usage:
  agent-crawler "topic"             run one non-interactive research task
  agent-crawler --tui               open the interactive terminal UI
  agent-crawler                     open TUI when stdin is a TTY
  agent-crawler --no-tui "topic"    force one-shot mode
  agent-crawler "topic" --out FILE  write the answer to FILE

Options:
  --tui       force interactive TUI
  --no-tui    force one-shot mode
  --out FILE  write the final answer to FILE
  --json      print {"topic","answer"} JSON in one-shot mode
  -h, --help  show this help
`
}
