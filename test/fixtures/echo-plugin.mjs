/**
 * Test fixture: a minimal Cordis plugin loaded from a relative path.
 *
 * Lives outside src/ on purpose — it exists only to prove that a preset can
 * mount a plugin by path without any change to src/app.
 */
export const name = 'echo'

export const inject = ['tools']

export function apply(ctx, config = {}) {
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
      const text = rawArgs.text
      if (typeof text !== 'string') throw new Error('text must be a string')
      return `${prefix}${text}`
    },
  }), 'tool:echo')
}
