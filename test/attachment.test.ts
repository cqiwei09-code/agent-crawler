import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  AttachmentError,
  admitEncodedImages,
  detectImage,
} from '../src/core/attachment/index.ts'
import { LocalAttachmentStore } from '../src/plugins/attachment-local/index.ts'

/** A real 1x1 PNG, base64-encoded. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

/** Base64 of a 1x1 GIF. */
const GIF_BASE64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

async function withStore(
  limits: Record<string, unknown>,
  run: (ctx: Context) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'crawler-attach-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LocalAttachmentStore, { root, limits })
    await run(ctx)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

test('detectImage fully decodes PNG and GIF and rejects junk', async () => {
  const png = await detectImage(new Uint8Array(Buffer.from(PNG_BASE64, 'base64')))
  assert.equal(png.mediaType, 'image/png')
  assert.equal(png.width, 1)
  assert.equal(png.height, 1)
  assert.equal(png.depth, 'uchar')
  assert.equal(png.space, 'srgb')

  const gif = await detectImage(new Uint8Array(Buffer.from(GIF_BASE64, 'base64')))
  assert.equal(gif.mediaType, 'image/gif')

  await assert.rejects(() => detectImage(new Uint8Array([1, 2, 3])))
})

test('an image is stored by content address and read back', async () => {
  await withStore({}, async (ctx) => {
    const [ref] = await admitEncodedImages(ctx.attachments, [
      { mediaType: 'image/png', data: PNG_BASE64, name: '/home/user/photo.png' },
    ])

    assert.match(String(ref.attachmentId), /^sha256:[a-f0-9]{64}$/)
    assert.equal(ref.mediaType, 'image/png')
    assert.equal(ref.width, 1)
    assert.equal(ref.height, 1)
    assert.equal(ref.name, 'photo.png')

    const stored = await ctx.attachments.readImage(ref)
    assert.equal(stored.data.length, ref.bytes)
  })
})

test('the same bytes produce the same attachment id', async () => {
  await withStore({}, async (ctx) => {
    const [first] = await admitEncodedImages(ctx.attachments, [
      { mediaType: 'image/png', data: PNG_BASE64 },
    ])
    const [second] = await admitEncodedImages(ctx.attachments, [
      { mediaType: 'image/png', data: PNG_BASE64 },
    ])
    assert.equal(first?.attachmentId, second?.attachmentId)
  })
})

test('a declared type that contradicts the bytes is rejected', async () => {
  await withStore({}, async (ctx) => {
    await assert.rejects(
      () => admitEncodedImages(ctx.attachments, [
        { mediaType: 'image/jpeg', data: PNG_BASE64 },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'INVALID_IMAGE')
        return true
      },
    )
  })
})

test('non-canonical base64 is rejected', async () => {
  await withStore({}, async (ctx) => {
    await assert.rejects(
      () => admitEncodedImages(ctx.attachments, [
        { mediaType: 'image/png', data: `${PNG_BASE64}!!!` },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'INVALID_IMAGE_BASE64')
        return true
      },
    )
  })
})

test('an oversized image is rejected before anything is stored', async () => {
  await withStore({ maxImageBytes: 10 }, async (ctx) => {
    await assert.rejects(
      () => admitEncodedImages(ctx.attachments, [
        { mediaType: 'image/png', data: PNG_BASE64 },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'IMAGE_TOO_LARGE')
        return true
      },
    )
    await assert.rejects(() => ctx.attachments.readImage({
      attachmentId: 'sha256:' + '0'.repeat(64) as never,
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }))
  })
})

test('a batch over the image-count limit is rejected', async () => {
  await withStore({ maxImagesPerMessage: 1 }, async (ctx) => {
    await assert.rejects(
      () => admitEncodedImages(ctx.attachments, [
        { mediaType: 'image/png', data: PNG_BASE64 },
        { mediaType: 'image/gif', data: GIF_BASE64 },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'TOO_MANY_IMAGES')
        return true
      },
    )
  })
})

test('reading a missing object reports a missing attachment', async () => {
  await withStore({}, async (ctx) => {
    await assert.rejects(
      () => ctx.attachments.readImage({
        attachmentId: 'sha256:' + 'a'.repeat(64) as never,
        mediaType: 'image/png',
        bytes: 69,
        width: 1,
        height: 1,
      }),
      (error: unknown) => {
        assert.ok(error instanceof AttachmentError)
        assert.equal(error.code, 'ATTACHMENT_NOT_FOUND')
        return true
      },
    )
  })
})

test('read_image stores a local image and returns its reference', async () => {
  const root = await mkdtemp(join(tmpdir(), 'crawler-read-image-'))
  const ctx = new Context()
  try {
    const { ToolRegistry } = await import('../src/core/tools/registry.ts')
    const readImage = await import('../src/tools/read-image.ts')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LocalAttachmentStore, { root: join(root, 'attachments') })
    await ctx.plugin(readImage, { root })

    await writeFile(join(root, 'pic.png'), Buffer.from(PNG_BASE64, 'base64'))
    const output = await ctx.tools.execute('read_image', JSON.stringify({ path: 'pic.png' }))
    assert.ok(Array.isArray(output))
    const [text, image] = output as Array<Record<string, unknown>>
    assert.match(String(text?.text), /Image: pic\.png \(1x1, 69 bytes\)/)
    const ref = image?.attachment as Record<string, unknown>
    assert.match(String(ref.attachmentId), /^sha256:[a-f0-9]{64}$/)
    assert.equal(ref.mediaType, 'image/png')
    assert.equal(ref.width, 1)
    assert.equal(ref.height, 1)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('read_image rejects a path outside the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'crawler-read-image-'))
  const ctx = new Context()
  try {
    const { ToolRegistry } = await import('../src/core/tools/registry.ts')
    const readImage = await import('../src/tools/read-image.ts')
    await ctx.plugin(ToolRegistry)
    await ctx.plugin(LocalAttachmentStore, { root: join(root, 'attachments') })
    await ctx.plugin(readImage, { root })

    await assert.rejects(
      () => ctx.tools.execute('read_image', JSON.stringify({ path: '../../etc/passwd.png' })),
      /escapes workspace/,
    )
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
