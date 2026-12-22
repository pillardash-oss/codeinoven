import { describe, expect, it } from 'vitest'
import { beautifyFileContent } from '$lib/file-beautify'
import { isJsonPreviewPath, supportsFilePreview } from '$lib/mime'
import {
  canAnnotateDocument,
  filePreviewFlags,
  hasAnyPreview,
  previewKindLabel
} from '$lib/components/files/project-files-panel-preview'

describe('JSON file preview', () => {
  it('offers a preview for JSON and JSONC but not JSON Lines', () => {
    expect(isJsonPreviewPath('package.json')).toBe(true)
    expect(isJsonPreviewPath('settings.jsonc')).toBe(true)
    expect(isJsonPreviewPath('events.jsonl')).toBe(false)
    expect(supportsFilePreview('package.json')).toBe(true)
    expect(supportsFilePreview('settings.jsonc')).toBe(true)
  })

  it('labels the preview JSON and keeps annotations Markdown-only', () => {
    const flags = filePreviewFlags('package.json')
    expect(flags.json).toBe(true)
    expect(hasAnyPreview(flags)).toBe(true)
    expect(previewKindLabel(flags)).toBe('JSON')
    expect(canAnnotateDocument(flags)).toBe(false)
    expect(canAnnotateDocument(filePreviewFlags('README.md'))).toBe(true)
  })

  it('beautifies minified JSON for the preview without changing its data', () => {
    const outcome = beautifyFileContent('package.json', '{"name":"app","tags":["a","b"]}')
    expect(outcome).toEqual({
      status: 'formatted',
      text: '{\n  "name": "app",\n  "tags": [\n    "a",\n    "b"\n  ]\n}'
    })
  })
})
