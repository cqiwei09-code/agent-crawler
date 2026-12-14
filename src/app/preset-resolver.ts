import type { Plugin } from '@deepseek-ai/cordis'
import { isPathRef, resolvePresetPath } from './preset-loader.ts'

type ModuleLoader = () => Promise<Plugin>

/**
 * Load a plugin module from a path in the preset.
 *
 * This is the escape hatch for plugins that are not in the built-in table:
 * write the module, add one YAML entry, and no app code changes.
 */
async function loadFromPath(name: string): Promise<Plugin> {
  const file = resolvePresetPath(name)
  let module: Record<string, unknown>
  try {
    module = await import(file)
  } catch (error) {
    throw new Error(
      `preset plugin "${name}" failed to load from ${file}: ${(error as Error).message}`,
    )
  }
  // A Cordis plugin module has an apply() function; named exports are services.
  const plugin = typeof module.apply === 'function' ? module : module.default
  if (plugin === undefined) {
    throw new Error(`preset plugin "${name}" has no apply() and no default export (${file})`)
  }
  return plugin as Plugin
}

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
  'web-fetch-firecrawl': async () => (
    await import('../plugins/web-fetch/backends/firecrawl.ts')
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
  'llm-openai-responses': async () => (
    await import('../plugins/providers/openai-responses-provider/index.ts')
  ) as unknown as Plugin,
  'llm-gemini': async () => (
    await import('../plugins/providers/gemini-provider/index.ts')
  ) as unknown as Plugin,
  'browse-service': async () => (
    await import('../plugins/firecrawl-browse/service.ts')
  ) as unknown as Plugin,
  'tool-browse-interact': async () => (
    await import('../plugins/firecrawl-browse/tool.ts')
  ) as unknown as Plugin,
  'tool-subagent': async () => (
    await import('../plugins/subagent/tool.ts')
  ) as unknown as Plugin,
  'tool-read-image': async () => (
    await import('../tools/read-image.ts')
  ) as unknown as Plugin,
  'attachment-local': async () => {
    const { LocalAttachmentStore } = await import('../plugins/attachment/store.ts')
    return LocalAttachmentStore
  },
}

/**
 * Resolve one preset plugin entry to a Cordis plugin module.
 *
 * `name` is either a relative path (loaded from disk) or a built-in resolver
 * key (looked up in the table above).
 */
export async function resolvePresetPlugin(name: string): Promise<Plugin> {
  if (isPathRef(name)) return loadFromPath(name)
  const load = modules[name]
  if (load === undefined) {
    throw new Error(`unknown preset plugin: ${name}`)
  }
  return load()
}
