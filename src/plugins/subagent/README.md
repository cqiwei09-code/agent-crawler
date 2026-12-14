# Supervised Research Subagent (`tool-subagent`)

Cordis plugin (`src/plugins/subagent/tool.ts`) registering the `research_subtasks` tool.

## Design Goals

1. **Isolated Context & Distillation**: Each subtask executes inside a fresh Cordis `Session` via `ctx.agent.run(...)`. Raw scraped web pages stay inside the child session and are discarded on disposal; only a compact evidence summary (<= 1,400 chars) and primary source URLs are injected back into the parent turn.
2. **Supervision & Early Pruning**:
   - Hard round cap (`maxRounds = 4`), soft synthesis deadline (`38s`), and hard timeout (`48s`).
   - `abortOnStall: true`: if a subtask spends 2 consecutive rounds hitting 403/errors or discovering no new search URLs, `AgentLoop` terminates the child tool loop early and synthesizes partial findings immediately.
   - `excludeTools: ['research_subtasks']`: prevents nested subagent recursion.
3. **Telemetry Bubbling**: Token usage (`onUsage`) and child tool activity (`onSubagentTool`) bubble up to the root turn via `AsyncLocalStorage` in `AgentLoop`, keeping `RunLedger`, TUI `StatusBar`, and `bench-history.jsonl` accurate.
