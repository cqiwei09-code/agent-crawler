import { parseArgs } from 'node:util'

/** Harness Bench invocation: `crawler --baseurl U --key K prompt "..."`. */
export interface BenchOptions {
  /** Model base URL provided per task by the bench runner. */
  readonly baseURL: string
  /** Temporary credential provided per task by the bench runner. */
  readonly key: string
  /** The task prompt, kept verbatim (spaces, quotes, newlines, links). */
  readonly prompt: string
}

/** Parsed command-line options for the app entry point. */
export interface CliOptions {
  readonly tui: boolean
  readonly noTui: boolean
  readonly topic: string | undefined
  readonly out: string | undefined
  readonly json: boolean
  readonly help: boolean
  /** Set when invoked in Harness Bench mode. */
  readonly bench: BenchOptions | undefined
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
      baseurl: { type: 'string' },
      key: { type: 'string' },
    },
  })

  const bench = parseBench(values.baseurl, values.key, positionals)

  const tui = values.tui === true
  const noTui = values['no-tui'] === true
  if (tui && noTui) throw new Error('--tui and --no-tui cannot be used together')

  return {
    tui,
    noTui,
    // Bench mode consumes `prompt` and its argument, so no topic is left over.
    topic: bench === undefined ? positionals.join(' ').trim() || undefined : undefined,
    out: values.out,
    json: values.json === true,
    help: values.help === true,
    bench,
  }
}

/**
 * Recognize the Harness Bench form.
 *
 * The runner calls `crawler --baseurl U --key K prompt "<text>"`. The prompt
 * text is everything after the literal `prompt` word, kept verbatim so spaces,
 * quotes, newlines and attachment links survive.
 */
function parseBench(
  baseurl: string | undefined,
  key: string | undefined,
  positionals: readonly string[],
): BenchOptions | undefined {
  if (baseurl === undefined && key === undefined) return undefined
  if (baseurl === undefined) throw new Error('--baseurl is required in bench mode')
  if (key === undefined) throw new Error('--key is required in bench mode')
  if (positionals[0] !== 'prompt') {
    throw new Error('bench mode expects: --baseurl U --key K prompt "<text>"')
  }
  const prompt = positionals.slice(1).join(' ')
  if (prompt.trim() === '') throw new Error('bench mode requires a non-empty prompt')
  return { baseURL: baseurl, key, prompt }
}

/** Print the supported CLI usage. */
export function usage(): string {
  return `Usage:
  crawler "topic"             run one non-interactive research task
  crawler --tui               open the interactive terminal UI
  crawler                     open TUI when stdin is a TTY
  crawler --no-tui "topic"    force one-shot mode
  crawler "topic" --out FILE  write the answer to FILE
  crawler --baseurl U --key K prompt "..."   Harness Bench mode (one task)

Options:
  --tui       force interactive TUI
  --no-tui    force one-shot mode
  --out FILE  write the final answer to FILE
  --json      print {"topic","answer"} JSON in one-shot mode
  -h, --help  show this help
`
}
