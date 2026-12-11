import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildOpenCodePromptParts } from '../../../src/main/drivers/opencode/opencode-prompt'
import type { PromptAttachment } from '../../../src/lib/types'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d
])

let root = ''

function attachmentFor(name: string, mime: string): PromptAttachment {
  return { mime, url: pathToFileURL(join(root, name)).href, filename: name }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cio-opencode-prompt-'))
  await writeFile(join(root, 'milogs.db'), Buffer.from('SQLite format 3\u0000', 'binary'))
  await writeFile(join(root, 'screenshot.png'), PNG_BYTES)
  await writeFile(join(root, 'notes.json'), JSON.stringify({ hello: 'world' }))
  await writeFile(join(root, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('buildOpenCodePromptParts', () => {
  it('names an opaque binary attachment in text instead of sending a file part', async () => {
    const parts = await buildOpenCodePromptParts([
      attachmentFor('milogs.db', 'application/octet-stream')
    ])

    expect(parts).toHaveLength(1)
    expect(parts[0]?.['type']).toBe('text')
    const text = String(parts[0]?.['text'] ?? '')
    expect(text).toContain('milogs.db')
    expect(text).toContain('application/octet-stream')
    expect(text).toContain(join(root, 'milogs.db'))
    expect(text).toContain('file-reading tools')
  })

  it('keeps an image attachment as a file part', async () => {
    const parts = await buildOpenCodePromptParts([attachmentFor('screenshot.png', 'image/png')])

    expect(parts).toHaveLength(1)
    expect(parts[0]?.['type']).toBe('file')
    expect(parts[0]?.['mime']).toBe('image/png')
  })

  it('inlines a text attachment as fenced content', async () => {
    const parts = await buildOpenCodePromptParts([attachmentFor('notes.json', 'application/json')])

    expect(parts).toHaveLength(1)
    expect(parts[0]?.['type']).toBe('text')
    expect(String(parts[0]?.['text'] ?? '')).toContain('"hello":"world"')
  })

  it('inlines an SVG attachment as markup', async () => {
    const parts = await buildOpenCodePromptParts([attachmentFor('diagram.svg', 'image/svg+xml')])

    expect(parts).toHaveLength(1)
    expect(parts[0]?.['type']).toBe('text')
    expect(String(parts[0]?.['text'] ?? '')).toContain('<svg')
  })

  it('inlines an embedded text attachment instead of staging it as an image', async () => {
    const parts = await buildOpenCodePromptParts([
      {
        mime: 'text/plain',
        url: `data:text/plain;base64,${Buffer.from('pasted note').toString('base64')}`,
        filename: 'pasted.txt'
      }
    ])

    expect(parts).toHaveLength(1)
    expect(parts[0]?.['type']).toBe('text')
    expect(String(parts[0]?.['text'] ?? '')).toContain('pasted note')
  })

  it('still reports an opaque attachment whose file is gone', async () => {
    const parts = await buildOpenCodePromptParts([
      attachmentFor('missing.db', 'application/octet-stream')
    ])

    expect(parts).toHaveLength(1)
    expect(parts[0]?.['type']).toBe('text')
    expect(String(parts[0]?.['text'] ?? '')).toContain('missing.db')
  })
})
