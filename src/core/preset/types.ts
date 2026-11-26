import type { Fiber, Plugin } from '@deepseek-ai/cordis'

/** One plugin entry in a preset declaration. */
export interface PluginRef {
  /** Stable identity of this entry inside the preset. */
  readonly id: string
  /** Resolver key, such as `tool-web-search` or a package name. */
  readonly name: string
  /** Plugin-specific configuration passed to `ctx.plugin`. */
  readonly config?: unknown
  /** Skip this entry without removing it from the declaration. */
  readonly disabled?: boolean
}

/** A declarative composition of plugins. */
export interface PresetDefinition {
  /** Stable preset identity. */
  readonly id: string
  /** Plugins mounted in declaration order. */
  readonly plugins: readonly PluginRef[]
}

/** Mounted preset, retaining the fibers needed for unmounting. */
export interface PresetGeneration {
  readonly id: string
  readonly plugins: readonly PluginRef[]
  readonly fibers: readonly Fiber[]
}

/** Resolve a plugin name from a preset declaration. */
export type PresetResolver = (name: string) => Promise<Plugin>
