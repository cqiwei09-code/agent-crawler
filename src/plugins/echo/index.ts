import type { Context } from '@deepseek-ai/cordis'

/** Cordis plugin name used by diagnostics. */
export const name = 'echo'

/** The tool needs the registry service. */
export const inject = ['tools']

/** Configuration accepted by the echo plugin. */
export interface Config {
  /** Text prepended to every echo result; proves YAML config reaches the plugin. */
  prefix?: string
}

/**
 * Echo tool plugin (`echo`).
 *
 * Minimal plugin used to prove dynamic preset loading: it lives outside the
 * built-in resolver table and is mounted from a relative path in the YAML.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const prefix = config.prefix ?? ''

  ctx.effect(() => ctx.tools.register({
    name: 'echo',
    description: 'Return the given text unchanged. Used to verify dynamic plugin loading.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to return.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    async execute(rawArgs) {
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
        throw new Error('arguments must be an object')
      }
      const text = (rawArgs as Record<string, unknown>).text
      if (typeof text !== 'string') throw new Error('text must be a string')
      return `${prefix}${text}`
    },
  }), 'tool:echo')
}
