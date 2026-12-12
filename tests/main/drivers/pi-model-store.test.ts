// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { piModelStoreSignature } from '../../../src/main/drivers/pi/pi-model-store'

/**
 * The Pi catalog store is what tells the picker its model list went stale.
 *
 * Pi publishes new models through `models-store.json` without any local config
 * changing, so the signature has to move when that remote catalog moves and stay
 * put otherwise — `checkedAt` in particular changes on every refresh pass and
 * must not churn the cached picker.
 */

let agentDirectory: string

beforeEach(async () => {
  agentDirectory = await mkdtemp(join(tmpdir(), 'cio-pi-store-'))
})

afterEach(async () => {
  await rm(agentDirectory, { recursive: true, force: true })
})

async function writeStore(store: unknown): Promise<void> {
  await writeFile(join(agentDirectory, 'models-store.json'), JSON.stringify(store))
}

describe('piModelStoreSignature', () => {
  it('is empty when the account has no store yet', async () => {
    expect(await piModelStoreSignature(agentDirectory)).toBe('')
    expect(await piModelStoreSignature(undefined)).toBe('')
  })

  it('is empty for an unreadable or malformed store instead of throwing', async () => {
    await writeFile(join(agentDirectory, 'models-store.json'), 'not json')
    expect(await piModelStoreSignature(agentDirectory)).toBe('')
    await writeStore([{ unexpected: true }])
    expect(await piModelStoreSignature(agentDirectory)).toBe('')
  })

  it('reports the upstream identity of every provider catalog', async () => {
    await writeStore({
      opencode: { models: {}, lastModified: 1796130354000, etag: 'W/"a"', checkedAt: 1 },
      'opencode-go': { models: {}, lastModified: 1796130355000, etag: 'W/"b"', checkedAt: 2 }
    })
    const signature = await piModelStoreSignature(agentDirectory)
    expect(signature).toContain('opencode:1796130354000:W/"a"')
    expect(signature).toContain('opencode-go:1796130355000:W/"b"')
  })

  it('ignores checkedAt, which moves on every refresh pass', async () => {
    await writeStore({
      opencode: { models: {}, lastModified: 1796130354000, etag: 'W/"a"', checkedAt: 1 }
    })
    const before = await piModelStoreSignature(agentDirectory)
    await writeStore({
      opencode: { models: {}, lastModified: 1796130354000, etag: 'W/"a"', checkedAt: 999 }
    })
    expect(await piModelStoreSignature(agentDirectory)).toBe(before)
  })

  it('moves when the upstream catalog changes', async () => {
    await writeStore({
      opencode: { models: {}, lastModified: 1796130354000, etag: 'W/"a"', checkedAt: 1 }
    })
    const before = await piModelStoreSignature(agentDirectory)
    await writeStore({
      opencode: { models: {}, lastModified: 1796819713562, etag: 'W/"c"', checkedAt: 1 }
    })
    expect(await piModelStoreSignature(agentDirectory)).not.toBe(before)
  })
})
