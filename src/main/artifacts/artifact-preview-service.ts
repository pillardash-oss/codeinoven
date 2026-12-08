import { createHash } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { appServiceRegistry } from '../system/app-service-registry'
import { Logger } from '../system/logger'

/**
 * The loopback origin inline artifacts are opened on, for the thread browser.
 *
 * An artifact is a fence inside a message: it has no file and no address, and
 * the in-app browser navigates http(s) only. The page it should be therefore has
 * to exist somewhere a browser can reach, and this is that somewhere: the page
 * lives in memory, is served on one port for the life of the app, and is
 * addressed by the hash of its own bytes.
 *
 * Memory rather than a temp folder, and one origin rather than one per artifact,
 * for two reasons. A page written to disk is a page somebody has to clean up, and
 * every served directory takes one of the directory preview's bounded server
 * slots; neither is a cost an action as small as reading an artifact should pay.
 *
 * Nothing is sanitized here. The point of opening an artifact in a browser is
 * that it behaves as its author wrote it, and the loopback origin is what keeps
 * that safe for the app: the page is a document of its own, in a jar of its own,
 * with no path back into the app's own surface.
 */
export class ArtifactPreviewService {
  /** At most this many pages stay addressable; older ones fall out first. */
  private static readonly MAX_PAGES = 64
  private static readonly PAGE_PATH = /^\/([a-f0-9]{32})\.html$/u
  private server: Server | null = null
  private starting: Promise<string> | null = null
  private origin: string | null = null
  /** Pages by content hash, most recently published last. */
  private readonly pages = new Map<string, string>()

  /**
   * Make one page reachable and return the URL to open in the browser.
   *
   * The address is derived from the page itself, so opening the same artifact
   * twice lands on the same URL and the tab keeps working with the page already
   * in the map. Publishing again refreshes that entry rather than growing it.
   */
  async publish(page: string): Promise<string> {
    const key = createHash('sha256').update(page).digest('hex').slice(0, 32)
    this.pages.delete(key)
    this.pages.set(key, page)
    this.forgetBeyondCapacity()
    return `${await this.start()}/${key}.html`
  }

  private async start(): Promise<string> {
    if (this.origin) return this.origin
    if (this.starting) return this.starting
    const starting = (async (): Promise<string> => {
      const server = createServer((request, response) => {
        try {
          this.respond(request.url ?? '/', response)
        } catch (error) {
          Logger.error('Artifact preview response failed:', error)
          response.statusCode = 500
          response.end('Artifact preview failed')
        }
      })
      try {
        await new Promise<void>((resolvePromise, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolvePromise)
        })
        const address = server.address()
        if (!address || typeof address === 'string') {
          throw new Error('Artifact preview port unavailable')
        }
        const origin = `http://127.0.0.1:${address.port}`
        this.server = server
        this.origin = origin
        // Announce the origin so the task manager shows the server the app is
        // holding for the artifacts opened in this session.
        appServiceRegistry.register({
          id: 'artifact-preview',
          kind: 'server',
          name: 'Artifact preview server',
          detail: origin,
          scope: 'app',
          port: address.port,
          url: origin
        })
        return origin
      } catch (error) {
        server.close()
        throw error
      }
    })()
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = null
    }
  }

  private respond(url: string, response: ServerResponse): void {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    // An artifact changes when the message does, and a browser reload should
    // read the page the app has now, not the one it cached.
    response.setHeader('Cache-Control', 'no-store')
    const path = url.split('?')[0] ?? ''
    const match = ArtifactPreviewService.PAGE_PATH.exec(path)
    const page = match ? this.pages.get(match[1]) : undefined
    if (page === undefined) {
      response.statusCode = 404
      response.setHeader('Content-Type', 'text/plain; charset=utf-8')
      response.end('Not found')
      return
    }
    response.statusCode = 200
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.setHeader('Content-Length', String(Buffer.byteLength(page)))
    response.end(page)
  }

  private forgetBeyondCapacity(): void {
    while (this.pages.size > ArtifactPreviewService.MAX_PAGES) {
      const oldest = this.pages.keys().next().value
      if (oldest === undefined) return
      this.pages.delete(oldest)
    }
  }

  async dispose(): Promise<void> {
    await this.starting?.catch(() => undefined)
    const server = this.server
    this.server = null
    this.origin = null
    this.pages.clear()
    appServiceRegistry.unregister('artifact-preview')
    if (!server) return
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }
}
