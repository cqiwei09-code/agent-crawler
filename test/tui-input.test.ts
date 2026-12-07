import assert from 'node:assert/strict'
import { test } from 'node:test'
import { imageFromOsc, imageTargetFromText, normalizeImageTarget } from '../src/app/tui.ts'

/** A real 1x1 PNG as base64. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

test('normalizeImageTarget cleans dragged-in path forms', () => {
  assert.equal(normalizeImageTarget('data/a.png'), 'data/a.png')
  assert.equal(normalizeImageTarget('"data/a b.png"'), 'data/a b.png')
  assert.equal(normalizeImageTarget("'data/a.png'"), 'data/a.png')
  assert.equal(normalizeImageTarget('data/a\\ b.png'), 'data/a b.png')
  assert.equal(normalizeImageTarget('file:///root/x.png'), '/root/x.png')
})

test('a bare image path is recognized as an image target', () => {
  assert.equal(imageTargetFromText('/root/x.png'), '/root/x.png')
  // An absolute path whose first segment is not a command word still counts.
  assert.equal(imageTargetFromText('/tmp/pic.png'), '/tmp/pic.png')
  assert.equal(imageTargetFromText('data/x.JPG'), 'data/x.JPG')
  assert.equal(imageTargetFromText('"file:///root/x.png"'), 'file:///root/x.png')
  assert.equal(imageTargetFromText('https://example.com/x.webp'), 'https://example.com/x.webp')
  assert.equal(imageTargetFromText('C:\\pics\\x.png'), 'C:\\pics\\x.png')
})

test('ordinary prompts are not mistaken for image targets', () => {
  assert.equal(imageTargetFromText('这张图里是什么'), undefined)
  assert.equal(imageTargetFromText('/help'), undefined)
  assert.equal(imageTargetFromText('data/x.txt'), undefined)
  assert.equal(imageTargetFromText('data/x.png 里是什么'), undefined)
  assert.equal(imageTargetFromText(''), undefined)
})

test('an iTerm2 paste sequence yields the image bytes', () => {
  const seq = `\x1b]1337;File=name=${Buffer.from('x.png').toString('base64')}:${PNG}\x07`
  const image = imageFromOsc(seq)
  assert.equal(image?.mediaType, 'image/png')
  assert.equal(image?.data, PNG)
})

test('a Kitty paste sequence yields the image bytes', () => {
  const seq = `\x1b_Gf=100,a=T;${PNG}\x1b\\`
  const image = imageFromOsc(seq)
  assert.equal(image?.mediaType, 'image/png')
  assert.equal(image?.data, PNG)
})

test('ordinary input is not treated as a pasted image', () => {
  assert.equal(imageFromOsc('hello'), undefined)
  assert.equal(imageFromOsc('\x1b[A'), undefined)
})

test('slash commands are never treated as image targets', () => {
  assert.equal(imageTargetFromText('/image data/x.png'), undefined)
  assert.equal(imageTargetFromText('/help'), undefined)
})
