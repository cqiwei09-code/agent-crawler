/** One tool call result reported to the memory. */
export interface Outcome {
  /** The result was good enough that the tool stopped trying other options. */
  useful: boolean
  /** Backend latency; diagnostics only. */
  latencyMs: number
}

/** Counters for one tool option in one category. */
export interface MemoryEntry {
  calls: number
  useful: number
  retried: number
  failures: number
  totalLatencyMs: number
}

/** Persisted memory file. `tools[tool][option][category]` holds the counters. */
export interface MemoryFile {
  version: 2
  tools: Record<string, Record<string, Record<string, MemoryEntry>>>
}

/** One option's counters with its computed effective rate. */
export interface MemoryRow {
  option: string
  entry: MemoryEntry
  effectiveRate: number
}
