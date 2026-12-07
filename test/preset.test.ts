import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { PresetRegistry } from '../src/core/preset/index.ts'
import { ToolRegistry } from '../src/core/tools/registry.ts'
import { loadPresetFile, parsePreset } from '../src/app/preset-loader.ts'
import { resolvePresetPlugin } from '../src/app/preset-resolver.ts'

test('preset YAML parses into plugin references', async () => {
  const definition = parsePreset(`
id: demo
plugins:
  - id: first
    name: first-plugin
  - id: second
    name: second-plugin
    config:
      enabled: true
    disabled: true
`)

  assert.equal(definition.id, 'demo')
  assert.deepEqual(definition.plugins, [
    { id: 'first', name: 'first-plugin' },
    { id: 'second', name: 'second-plugin', config: { enabled: true }, disabled: true },
  ])
})

test('the standard preset file is valid', async () => {
  const definition = await loadPresetFile('src/core/preset/standard.yml')
  assert.equal(definition.id, 'standard')
  assert.ok(definition.plugins.some((plugin) => plugin.name === 'tool-web-search'))
  assert.ok(definition.plugins.some((plugin) => plugin.name === 'web-search-service'))
  assert.ok(definition.plugins.some((plugin) => plugin.name === 'tool-web-fetch'))
  assert.ok(definition.plugins.some((plugin) => plugin.name === 'web-fetch-service'))
})

test('every standard preset entry resolves to a plugin module', async () => {
  const definition = await loadPresetFile('src/core/preset/standard.yml')
  for (const ref of definition.plugins) {
    const plugin = await resolvePresetPlugin(ref.name)
    assert.ok(plugin !== undefined, `unresolved preset plugin: ${ref.name}`)
  }
})

test('disabled preset entries are not resolved or mounted', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(PresetRegistry)
    let resolved = 0
    const mounted = await ctx.presets.mount({
      id: 'disabled',
      plugins: [{ id: 'off', name: 'off', disabled: true }],
    }, async () => {
      resolved++
      throw new Error('disabled plugin must not resolve')
    })
    assert.equal(resolved, 0)
    assert.equal(mounted.fibers.length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('preset mount and unmount add and remove tool registrations', async () => {
  const fakeTool = {
    name: 'fake-tool',
    inject: ['tools'],
    apply(ctx: Context): void {
      ctx.effect(() => ctx.tools.register({
        name: 'fake_tool',
        description: 'fake',
        parameters: { type: 'object' },
        async execute() {
          return 'ok'
        },
      }), 'fake-tool')
    },
  }

  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(PresetRegistry)

    const mounted = await ctx.presets.mount({
      id: 'test',
      plugins: [{ id: 'fake', name: 'fake-tool' }],
    }, async (name) => {
      if (name !== 'fake-tool') throw new Error(`unexpected plugin: ${name}`)
      return fakeTool
    })

    assert.equal(mounted.fibers.length, 1)
    assert.ok(ctx.tools.schemas().some((tool) => tool.name === 'fake_tool'))

    await ctx.presets.unmount('test')
    assert.ok(!ctx.tools.schemas().some((tool) => tool.name === 'fake_tool'))
    assert.deepEqual(ctx.presets.ids(), [])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a plugin loaded from a relative path mounts and registers its tool', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(PresetRegistry)

    const mounted = await ctx.presets.mount({
      id: 'path',
      plugins: [
        { id: 'echo', name: '../plugins/echo/index.ts', config: { prefix: 'echo: ' } },
      ],
    }, resolvePresetPlugin)

    assert.equal(mounted.fibers.length, 1)
    const schema = ctx.tools.schemas().find((tool) => tool.name === 'echo')
    assert.ok(schema !== undefined)
    assert.equal(await ctx.tools.execute('echo', JSON.stringify({ text: 'hi' })), 'echo: hi')

    await ctx.presets.unmount('path')
    assert.ok(!ctx.tools.schemas().some((tool) => tool.name === 'echo'))
  } finally {
    await ctx.fiber.dispose()
  }
})

test('an unknown relative path reports the resolved file', async () => {
  await assert.rejects(
    () => resolvePresetPlugin('../plugins/missing/index.ts'),
    /failed to load from .*missing/,
  )
})

test('relative paths are detected but built-in keys are not', async () => {
  const { isPathRef, resolvePresetPath } = await import('../src/app/preset-loader.ts')
  assert.equal(isPathRef('./plugins/echo/index.ts'), true)
  assert.equal(isPathRef('../plugins/echo/index.ts'), true)
  assert.equal(isPathRef('tool-read-file'), false)
  assert.equal(resolvePresetPath('../plugins/echo/index.ts'), resolvePresetPath('../plugins/echo/index.ts'))
  assert.match(resolvePresetPath('../plugins/echo/index.ts'), /src\/plugins\/echo\/index\.ts$/)
})
