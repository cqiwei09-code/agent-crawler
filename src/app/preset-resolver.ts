import type { Plugin } from '@deepseek-ai/cordis'

type ModuleLoader = () => Promise<Plugin>

/**
 * Local preset plugin registry.
 *
 * YAML uses stable resolver keys; this file is the only place that maps those
 * keys to concrete modules. Core preset code never imports these modules.
 */
const modules: Record<string, ModuleLoader> = {
  'tool-memory': async () => {
    const { ToolMemoryService } = await import('../plugins/tool-memory/index.ts')
    return ToolMemoryService
  },
  'web-search-service': async () => {
    const { WebSearchService } = await import('../plugins/websearch/service.ts')
    return WebSearchService
  },
  'web-search-deepseek': async () => (
    await import('../plugins/websearch/backends/deepseek.ts')
  ) as unknown as Plugin,
  'web-search-tavily': async () => (
    await import('../plugins/websearch/backends/tavily.ts')
  ) as unknown as Plugin,
  'web-search-serper': async () => (
    await import('../plugins/websearch/backends/serper.ts')
  ) as unknown as Plugin,
  'web-fetch-service': async () => {
    const { WebFetchService } = await import('../plugins/web-fetch/service.ts')
    return WebFetchService
  },
  'web-fetch-deepseek': async () => (
    await import('../plugins/web-fetch/backends/deepseek.ts')
  ) as unknown as Plugin,
  'web-fetch-tavily': async () => (
    await import('../plugins/web-fetch/backends/tavily.ts')
  ) as unknown as Plugin,
  'web-fetch-serper': async () => (
    await import('../plugins/web-fetch/backends/serper.ts')
  ) as unknown as Plugin,
  'web-fetch-http': async () => (
    await import('../plugins/web-fetch/http.ts')
  ) as unknown as Plugin,
  'tool-web-search': async () => (
    await import('../plugins/websearch/tool.ts')
  ) as unknown as Plugin,
  'tool-web-fetch': async () => (
    await import('../plugins/web-fetch/tool.ts')
  ) as unknown as Plugin,
  'tool-read-file': async () => (
    await import('../tools/read-file.ts')
  ) as unknown as Plugin,
}

/** Resolve one preset plugin key to a Cordis plugin module. */
export async function resolvePresetPlugin(name: string): Promise<Plugin> {
  const load = modules[name]
  if (load === undefined) {
    throw new Error(`unknown preset plugin: ${name}`)
  }
  return load()
}
