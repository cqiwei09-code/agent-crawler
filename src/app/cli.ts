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
  readonly from: string | undefined
  readonly to: string | undefined
  readonly help: boolean
  /** Set when invoked in Harness Bench mode. */
  readonly bench: BenchOptions | undefined
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** Validate a `YYYY-MM-DD` calendar date string. */
function parseIsoDate(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  const match = DATE_PATTERN.exec(trimmed)
  if (match === null) throw new Error(`${flag} must be in YYYY-MM-DD format, got "${value}"`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() + 1 !== month
    || parsed.getUTCDate() !== day
  ) {
    throw new Error(`${flag} is not a valid calendar date: "${value}"`)
  }
  return trimmed
}

/**
 * Parse the small CLI surface without adding a command-line dependency.
 * Positionals are joined so an unquoted topic can still work.
 */
/**
 * Split argv at the bench `prompt` subcommand so prompt text starting with `-`
 * or `--` (e.g. Markdown bullets) is never parsed as CLI flags by `parseArgs`.
 */
function splitBenchPromptArgv(argv: readonly string[]): { head: string[]; benchTail?: string[] } {
  const hasBenchFlag = argv.some((arg) => arg === '--baseurl' || arg.startsWith('--baseurl=') || arg === '--key' || arg.startsWith('--key='))
  if (!hasBenchFlag) return { head: [...argv] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--baseurl' || arg === '--key' || arg === '--out' || arg === '--from' || arg === '--to') {
      i++
      continue
    }
    if (arg === 'prompt') {
      return { head: argv.slice(0, i), benchTail: argv.slice(i) }
    }
  }
  return { head: [...argv] }
}

export function parseCli(argv: readonly string[]): CliOptions {
  const { head, benchTail } = splitBenchPromptArgv(argv)
  const { values, positionals: parsedPositionals } = parseArgs({
    args: head,
    allowPositionals: true,
    options: {
      tui: { type: 'boolean' },
      'no-tui': { type: 'boolean' },
      out: { type: 'string' },
      json: { type: 'boolean' },
      from: { type: 'string' },
      to: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      baseurl: { type: 'string' },
      key: { type: 'string' },
    },
  })

  const positionals = benchTail === undefined ? parsedPositionals : [...parsedPositionals, ...benchTail]
  const bench = parseBench(values.baseurl, values.key, positionals)

  const tui = values.tui === true
  const noTui = values['no-tui'] === true
  if (tui && noTui) throw new Error('--tui and --no-tui cannot be used together')

  const from = parseIsoDate(values.from, '--from')
  const to = parseIsoDate(values.to, '--to')
  if (from !== undefined && to !== undefined && from > to) {
    throw new Error(`--from (${from}) must be on or before --to (${to})`)
  }

  return {
    tui,
    noTui,
    // Bench mode consumes `prompt` and its argument, so no topic is left over.
    topic: bench === undefined ? positionals.join(' ').trim() || undefined : undefined,
    out: values.out,
    json: values.json === true,
    from,
    to,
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
  crawler "topic"                    run one non-interactive research task
  crawler "topic" --from YYYY-MM-DD  filter research range (defaults to last 12 months)
  crawler "topic" --out FILE         write the Markdown report to FILE
  crawler --tui                      open the interactive terminal UI
  crawler                            open TUI when stdin is a TTY
  crawler --no-tui "topic"           force one-shot mode
  crawler --baseurl U --key K prompt "..."   Harness Bench mode (one task)

Options:
  --tui              force interactive TUI
  --no-tui           force one-shot mode
  --from YYYY-MM-DD  start date of the research window
  --to YYYY-MM-DD    end date of the research window
  --out FILE         write the final report to FILE
  --json             print structured JSON report in one-shot mode
  -h, --help         show this help
`
}
