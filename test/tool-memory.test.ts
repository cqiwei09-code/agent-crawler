import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolMemoryService } from '../src/plugins/tool-memory/index.ts'
import { normalizeMemory } from '../src/plugins/tool-memory/file.ts'

test('tool memory records counters and computes effective rates', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })

    await ctx.toolMemory.record('web_search', 'deepseek', 'academic', { useful: true, latencyMs: 100 })
    await ctx.toolMemory.record('web_search', 'deepseek', 'academic', { useful: false, latencyMs: 200 })
    await ctx.toolMemory.recordFailure('web_search', 'tavily', 'academic', 50)

    const rows = ctx.toolMemory.rows('web_search', 'academic')
    assert.deepEqual(rows.map((row) => row.option), ['deepseek', 'tavily'])
    const deepseek = rows[0]
    assert.equal(deepseek.entry.calls, 2)
    assert.equal(deepseek.entry.useful, 1)
    assert.equal(deepseek.entry.totalLatencyMs, 300)
    assert.equal(deepseek.effectiveRate, 0.5)
    assert.equal(ctx.toolMemory.rows('web_search', 'news').length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('tool memory persists across service instances and drops corrupt files', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  const first = new Context()
  try {
    await first.plugin(ToolMemoryService, { file })
    await first.toolMemory.record('web_search', 'serper', 'code', { useful: true, latencyMs: 10 })
  } finally {
    await first.fiber.dispose()
  }

  const second = new Context()
  try {
    await second.plugin(ToolMemoryService, { file })
    const rows = second.toolMemory.rows('web_search', 'code')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.entry.calls, 1)
    assert.equal(second.toolMemory.score('web_search', 'serper', 'code'), undefined)
  } finally {
    await second.fiber.dispose()
  }

  await writeFile(file, 'not json')
  const third = new Context()
  try {
    await third.plugin(ToolMemoryService, { file })
    assert.equal(third.toolMemory.rows('web_search', 'code').length, 0)
  } finally {
    await third.fiber.dispose()
  }
})

test('tool memory score needs evidence and rank falls back to input order', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    for (let index = 0; index < 4; index++) {
      await ctx.toolMemory.record('web_search', 'strong', 'academic', { useful: true, latencyMs: 1 })
      await ctx.toolMemory.record('web_search', 'weak', 'academic', { useful: false, latencyMs: 1 })
    }

    assert.ok(ctx.toolMemory.score('web_search', 'strong', 'academic')! > 0.75)
    assert.ok(ctx.toolMemory.score('web_search', 'weak', 'academic')! < 0.4)
    assert.equal(ctx.toolMemory.score('web_search', 'unknown', 'academic'), undefined)

    assert.deepEqual(
      ctx.toolMemory.rank('web_search', 'academic', ['weak', 'strong']),
      ['strong', 'weak'],
    )
    assert.deepEqual(
      ctx.toolMemory.rank('web_search', 'news', ['weak', 'strong']),
      ['weak', 'strong'],
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('tool memory prefers the faster option when scores are close', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    // Same success rate, very different latency: 5 useful calls each.
    for (let index = 0; index < 5; index++) {
      await ctx.toolMemory.record('web_fetch', 'slow', 'general', { useful: true, latencyMs: 8000 })
      await ctx.toolMemory.record('web_fetch', 'fast', 'general', { useful: true, latencyMs: 400 })
    }

    assert.deepEqual(
      ctx.toolMemory.rank('web_fetch', 'general', ['slow', 'fast']),
      ['fast', 'slow'],
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('tool memory still prefers a clearly better option over a faster one', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    for (let index = 0; index < 10; index++) {
      await ctx.toolMemory.record('web_fetch', 'reliable', 'general', { useful: true, latencyMs: 3000 })
      await ctx.toolMemory.record('web_fetch', 'flaky', 'general', { useful: false, latencyMs: 100 })
    }

    assert.deepEqual(
      ctx.toolMemory.rank('web_fetch', 'general', ['flaky', 'reliable']),
      ['reliable', 'flaky'],
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('tool memory marks an approximate repeat as retried', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    for (let index = 0; index < 3; index++) {
      await ctx.toolMemory.record('web_search', 'deepseek', 'general', { useful: true, latencyMs: 1 })
    }
    ctx.toolMemory.remember('web_search', 'cordis plugin framework', 'deepseek', 'general')
    ctx.toolMemory.markRetry('web_search', 'cordis plugin framework!')
    ctx.toolMemory.markRetry('web_search', 'completely different input words')

    const row = ctx.toolMemory.rows('web_search', 'general')[0]
    assert.equal(row?.entry.retried, 1)
    assert.equal(row?.effectiveRate, 2 / 3)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('tool memory migrates the v1 provider-stats format', async () => {
  assert.deepEqual(normalizeMemory({
    version: 1,
    providers: {
      deepseek: {
        academic: { calls: 12, successful: 9, retried: 1, failures: 1, totalLatencyMs: 5400 },
      },
    },
  }), {
    version: 2,
    tools: {
      web_search: {
        deepseek: {
          academic: { calls: 12, useful: 9, retried: 1, failures: 1, totalLatencyMs: 5400 },
        },
      },
    },
  })
  assert.deepEqual(normalizeMemory({ version: 3, tools: {} }), { version: 2, tools: {} })
  assert.deepEqual(normalizeMemory('junk'), { version: 2, tools: {} })
})

test('tool memory writes the migrated file on next flush', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'crawler-mem-')), 'tool-memory.json')
  await writeFile(file, JSON.stringify({
    version: 1,
    providers: {
      deepseek: { academic: { calls: 12, successful: 9, retried: 1, failures: 1, totalLatencyMs: 5400 } },
    },
  }))

  const ctx = new Context()
  try {
    await ctx.plugin(ToolMemoryService, { file })
    await ctx.toolMemory.record('web_search', 'tavily', 'academic', { useful: true, latencyMs: 1 })
    await ctx.fiber.dispose()
    const saved = JSON.parse(await readFile(file, 'utf8')) as { version: number; tools: Record<string, Record<string, Record<string, { calls: number }>>> }
    assert.equal(saved.version, 2)
    assert.equal(saved.tools.web_search?.deepseek?.academic?.calls, 12)
    assert.equal(saved.tools.web_search?.tavily?.academic?.calls, 1)
    return
  } catch (error) {
    throw error
  } finally {
    if (ctx.toolMemory !== undefined) await rm(file, { force: true })
  }
})
