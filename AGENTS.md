# Agent Crawler — contributor notes

A small Cordis plugin workspace. Keep it small: add plugins before adding
packages, and add abstractions only when a real second consumer exists.

## Rules

- **Plugins, not frameworks.** New capabilities enter as Cordis plugins.
  Register clean-up through `ctx.effect()`.
- **Tools own their providers.** The agent talks only to the `ctx.tools`
  seam; a concrete provider (Tavily, an HTTP client) stays inside the tool
  plugin that needs it.
- **Composition is code for now.** `apps/cli/src/index.ts` composes plugins.
  Add a loader/config layer only when composition must vary by profile.
- **No premature abstractions.** The only service boundaries are
  `ctx.tools` and `ctx.agent`. Do not add session, storage, prompt manager,
  multi-provider adapter, or loader layers until a second consumer needs them.
- **One scope at a time.** Keep changes inside the current tools and loop;
  ask before adding a new capability.

## Commands

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm dev "<topic>"
pnpm crawler "<topic>"
pnpm test
```

## Layout

`apps/cli` composes plugins; `packages/agent` holds the agent plugin and the
DeepSeek client; `packages/tools` holds the registry plus one tool plugin per
file (`web-search`, `web-fetch`, `read-file`). Root `test/` holds the web_fetch
integration test and saved HTML fixtures.
