import { Service, type Context, type Fiber } from '@deepseek-ai/cordis'
import type {
  PresetDefinition,
  PresetGeneration,
  PresetResolver,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    presets: PresetRegistry
  }
}

/** Dispose a list of fibers in reverse registration order. */
async function disposeFibers(fibers: readonly Fiber[]): Promise<void> {
  for (const fiber of [...fibers].reverse()) {
    await fiber.dispose()
  }
}

/**
 * Generic preset registry (`ctx.presets`).
 *
 * It knows only plugin references and fibers. It never imports or inspects
 * concrete tools, providers, or plugin names.
 */
export class PresetRegistry extends Service {
  private readonly generations = new Map<string, PresetGeneration>()

  constructor(ctx: Context) {
    super(ctx, 'presets')
  }

  /** Mounted preset ids, in mount order. */
  ids(): string[] {
    return [...this.generations.keys()]
  }

  /** Look up one mounted preset. */
  get(id: string): PresetGeneration | undefined {
    return this.generations.get(id)
  }

  /**
   * Mount all enabled plugins in a preset.
   *
   * The resolver is supplied by the composition layer so Core stays unaware of
   * local plugin modules and package names.
   */
  async mount(
    definition: PresetDefinition,
    resolve: PresetResolver,
  ): Promise<PresetGeneration> {
    if (this.generations.has(definition.id)) {
      throw new Error(`preset already mounted: ${definition.id}`)
    }

    const fibers: Fiber[] = []
    try {
      for (const ref of definition.plugins) {
        if (ref.disabled === true) continue
        const plugin = await resolve(ref.name)
        const fiber = await this.ctx.root.plugin(plugin, ref.config)
        fibers.push(fiber)
      }
    } catch (error) {
      await disposeFibers(fibers)
      throw error
    }

    const generation: PresetGeneration = {
      id: definition.id,
      plugins: definition.plugins,
      fibers,
    }
    this.generations.set(definition.id, generation)
    return generation
  }

  /** Unmount one preset and dispose its plugin fibers in reverse order. */
  async unmount(id: string): Promise<void> {
    const generation = this.generations.get(id)
    if (generation === undefined) return
    this.generations.delete(id)
    await disposeFibers(generation.fibers)
  }

  /** Unmount every preset. */
  async unmountAll(): Promise<void> {
    for (const id of this.ids().reverse()) {
      await this.unmount(id)
    }
  }
}
