import { describe, expect, it } from 'vitest'
import {
  getFileTypeIconDataUri,
  getInlineFileTypeIconSvg
} from '../../../src/renderer/lib/components/files/file-type-icons'

describe('file-type-icons', () => {
  it('resolves the official Blood icon for .blood files', async () => {
    const dataUri = await getFileTypeIconDataUri('src/main.blood')
    expect(dataUri).toMatch(/^data:image\/svg\+xml;base64,/)

    const svg = await getInlineFileTypeIconSvg('src/main.blood')
    expect(svg).toContain('<svg')
    expect(svg).toContain('#dc1f3a')
    expect(svg).toContain('viewBox="0 0 1024 1024"')
  })

  it('matches the extension case-insensitively and ignores other files', async () => {
    expect(await getFileTypeIconDataUri('docs/EXAMPLE.BLOOD')).toMatch(/^data:image\/svg\+xml/)
    expect(await getFileTypeIconDataUri('src/notes.bloodx')).toBeNull()
  })
})
