import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactPreviewService } from '../../src/main/artifacts/artifact-preview-service'

let service: ArtifactPreviewService | null = null

afterEach(async () => {
  await service?.dispose()
  service = null
})

describe('ArtifactPreviewService', () => {
  it('serves a published page as the HTML the artifact is', async () => {
    service = new ArtifactPreviewService()
    const url = await service.publish('<!doctype html><html><body>Hello</body></html>')
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await response.text()).toBe('<!doctype html><html><body>Hello</body></html>')
  })

  it('addresses the same page by the same URL every time it is published', async () => {
    service = new ArtifactPreviewService()
    const page = '<!doctype html><html><body>Same</body></html>'
    expect(await service.publish(page)).toBe(await service.publish(page))
  })

  it('answers anything it does not hold with 404', async () => {
    service = new ArtifactPreviewService()
    const url = await service.publish('<!doctype html><html><body>Known</body></html>')
    const unknown = new URL(url)
    unknown.pathname = `/${'a'.repeat(32)}.html`
    const response = await fetch(unknown)
    expect(response.status).toBe(404)
  })

  it('drops its origin once disposed', async () => {
    const previews = new ArtifactPreviewService()
    const url = await previews.publish('<!doctype html><html><body>Bye</body></html>')
    await previews.dispose()
    await expect(fetch(url)).rejects.toThrow()
  })
})
