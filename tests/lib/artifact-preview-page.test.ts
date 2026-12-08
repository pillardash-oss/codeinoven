import { describe, expect, it } from 'vitest'
import { artifactPreviewPage } from '../../src/lib/artifact-preview-page'

describe('artifactPreviewPage', () => {
  it('wraps an HTML fragment in a document that keeps the fragment whole', () => {
    const source = '<section class="card"><style>.card{color:red}</style>Hi</section>'
    const page = artifactPreviewPage('html', source)
    expect(page.startsWith('<!doctype html>')).toBe(true)
    expect(page).toContain('<body>')
    expect(page).toContain(source)
  })

  it('serves a source that already states its own document untouched', () => {
    const source = '<!doctype html><html><head><title>Page</title></head><body>Hi</body></html>'
    expect(artifactPreviewPage('html', source)).toBe(source)
    expect(artifactPreviewPage('html', '<html lang="fr"><body>Salut</body></html>')).toBe(
      '<html lang="fr"><body>Salut</body></html>'
    )
  })

  it('does not mistake a commented-out document for the artifact document', () => {
    const page = artifactPreviewPage('html', '<!-- <html> --><p>Hi</p>')
    expect(page.startsWith('<!doctype html>')).toBe(true)
    expect(page).toContain('<p>Hi</p>')
  })

  it('centres an SVG picture in a page of its own', () => {
    const source = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" /></svg>'
    const page = artifactPreviewPage('svg', source)
    expect(page.startsWith('<!doctype html>')).toBe(true)
    expect(page).toContain('display:flex')
    expect(page).toContain(source)
  })

  it('keeps the artifact source exactly as authored', () => {
    const source = '<div onclick="alert(1)">click</div>'
    expect(artifactPreviewPage('html', source)).toContain(source)
  })
})
