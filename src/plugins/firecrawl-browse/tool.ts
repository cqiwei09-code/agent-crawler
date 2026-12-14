/**
 * `browse_interact` tool: drive a real cloud browser.
 *
 * One call opens a session, runs the requested actions, and returns the
 * outputs plus the session id. The caller decides whether to close it: keeping
 * it open lets a later call continue on the same logged-in browser, and
 * closing it saves profile changes.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { BrowseService } from './service.ts'
import type { BrowseAction } from './types.ts'

/** Cordis plugin name. */
export const name = 'tool-browse-interact'

/** The tool needs the registry and the browse seam. */
export const inject = ['tools', 'browse']

/** Maximum actions in one call, to bound cost and runtime. */
const MAX_ACTIONS = 10

/** Read the actions array from model arguments. */
function readActions(value: unknown): BrowseAction[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('actions must be a non-empty array')
  }
  if (value.length > MAX_ACTIONS) throw new Error(`actions must contain at most ${MAX_ACTIONS} entries`)
  return value.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`actions[${index}] must be an object`)
    }
    const entry = raw as Record<string, unknown>
    const type = entry['type']
    if (type === 'goto') {
      if (typeof entry['url'] !== 'string' || entry['url'].trim() === '') {
        throw new Error(`actions[${index}].url is required for goto`)
      }
      return { type: 'goto', url: entry['url'].trim() }
    }
    if (type === 'text') return { type: 'text' }
    if (type === 'code') {
      if (typeof entry['code'] !== 'string' || entry['code'].trim() === '') {
        throw new Error(`actions[${index}].code is required for code`)
      }
      const language = entry['language']
      if (language !== undefined && language !== 'node' && language !== 'python') {
        throw new Error(`actions[${index}].language must be node or python`)
      }
      return {
        type: 'code',
        code: entry['code'],
        ...(language === undefined ? {} : { language }),
        ...(typeof entry['timeout'] === 'number' ? { timeout: entry['timeout'] } : {}),
      }
    }
    throw new Error(`actions[${index}].type must be goto, text or code`)
  })
}

/** Format one action result for the model. */
function formatResult(index: number, action: BrowseAction, output: string): string {
  return `[${index}] ${action.type}\n${output}`
}

/** Register the browse tool. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register({
    name: 'browse_interact',
    description: 'Drive a real cloud browser to log in, click, scroll and read pages that plain fetching cannot reach (for example a video site). Opens a session, runs the actions, and returns their outputs. Keep the session open to continue later, or close it to save the login profile.',
    parameters: {
      type: 'object',
      properties: {
        profile: {
          type: 'string',
          description: 'Named profile to reuse saved login state. Use the same name across calls to stay logged in.',
        },
        session_id: {
          type: 'string',
          description: 'Continue an existing session instead of opening a new one.',
        },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_ACTIONS,
          description: 'Actions to run in order.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['goto', 'text', 'code'] },
              url: { type: 'string', description: 'For goto: the page to open.' },
              code: {
                type: 'string',
                description: 'For code: JavaScript (with a connected Playwright `page`) or Python. Use console.log to return data.',
              },
              language: { type: 'string', enum: ['node', 'python'] },
              timeout: { type: 'integer', minimum: 1, maximum: 300 },
            },
            required: ['type'],
            additionalProperties: false,
          },
        },
        close: {
          type: 'boolean',
          description: 'Close the session after the actions; saves profile changes.',
        },
      },
      required: ['actions'],
      additionalProperties: false,
    },
    async execute(rawArgs, signal) {
      if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
        throw new Error('arguments must be an object')
      }
      const args = rawArgs as Record<string, unknown>
      const actions = readActions(args['actions'])
      const profile = typeof args['profile'] === 'string' ? args['profile'] : undefined
      const existing = typeof args['session_id'] === 'string' ? args['session_id'] : undefined
      const browse = ctx.reflect.get('browse') as BrowseService | undefined
      if (browse === undefined) throw new Error('browse service is not mounted')

      const session = existing === undefined
        ? await browse.open({
            ...(profile === undefined ? {} : { profile }),
            ...(signal === undefined ? {} : { signal }),
          })
        : { id: existing }

      const lines: string[] = []
      if ('liveViewUrl' in session && session.liveViewUrl !== undefined) {
        lines.push(`Live view: ${session.liveViewUrl}`)
      }
      if ('interactiveLiveViewUrl' in session && session.interactiveLiveViewUrl !== undefined) {
        lines.push(`Take over (for login): ${session.interactiveLiveViewUrl}`)
      }
      lines.push(`Session: ${session.id}`)

      for (const [index, action] of actions.entries()) {
        const result = await browse.run(session.id, action, signal)
        lines.push(formatResult(index, action, result.output))
      }

      if (args['close'] === true) {
        await browse.close(session.id, signal)
        lines.push('Session closed; profile saved.')
      }
      return lines.join('\n\n')
    },
  }), 'tool:browse_interact')
}
