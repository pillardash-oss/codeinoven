import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PiSessionHost } from '../../src/main/drivers/pi/session-host/session-host'
import type {
  HostRequestEnvelope,
  HostResponseEnvelope
} from '../../src/main/drivers/pi/session-host/protocol'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  )
})

function host(): {
  handle: (request: HostRequestEnvelope) => Promise<HostResponseEnvelope>
  dispose: () => void
} {
  let captured: HostResponseEnvelope | null = null
  const instance = new PiSessionHost((line) => {
    if (line.type === 'response') captured = line
  })
  return {
    async handle(request) {
      captured = null
      await instance.handle(request)
      if (captured === null) throw new Error(`No response for ${request.id}`)
      return captured
    },
    dispose: () => instance.dispose()
  }
}

describe('hosted session extension runtime', () => {
  it('loads fresh extension instances when a session is replaced', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cio-host-reload-'))
    temporaryRoots.push(root)
    const cwd = join(root, 'work')
    const agentDir = join(root, 'agent')
    const probeFile = join(root, 'probe.txt')
    process.env['CIO_TEST_RELOAD_PROBE'] = probeFile
    const extension = join(root, 'probe-extension.js')
    // A session_start handler that performs an action through the extension
    // API: the old runtime is invalidated by the outgoing session's dispose, so
    // reusing those extensions makes this call throw before the line is written.
    await writeFile(
      extension,
      `import { appendFileSync } from 'node:fs'
export default function (pi) {
  pi.on('session_start', () => {
    const tools = pi.getActiveTools()
    appendFileSync(process.env.CIO_TEST_RELOAD_PROBE, 'start:' + tools.length + '\\n')
  })
}
`
    )
    const target = host()
    try {
      const created = await target.handle({
        type: 'request',
        id: 'create-1',
        sessionId: 'sess-reload',
        command: {
          type: 'create_session',
          cwd,
          agentDir,
          dialogs: true,
          extensionPaths: [extension]
        }
      })
      expect(created.ok).toBe(true)
      const replaced = await target.handle({
        type: 'request',
        id: 'replace-1',
        sessionId: 'sess-reload',
        command: { type: 'new_session' }
      })
      expect(replaced.ok).toBe(true)
      const lines = (await readFile(probeFile, 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatch(/^start:\d+$/)
      expect(lines[1]).toMatch(/^start:\d+$/)
    } finally {
      target.dispose()
      delete process.env['CIO_TEST_RELOAD_PROBE']
    }
  })
})
