import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sweepAppRetention } from '../../../src/main/cio-cleanup/app-retention-sweep'
import {
  PI_EXTENSIONS_DIRECTORY,
  piExtensionVersionSegment
} from '../../../src/main/drivers/pi/pi-extension-paths'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function touch(path: string, mtime: Date): Promise<void> {
  await mkdir(dirname(path), { recursive: true }).catch(() => undefined)
  await writeFile(path, 'x')
  await utimes(path, mtime, mtime)
  await utimes(dirname(path), mtime, mtime).catch(() => undefined)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

describe('sweepAppRetention', () => {
  it('removes stale logs, eph-cwd, caches, old extensions and orphan sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cio-retention-'))
    roots.push(root)
    const now = new Date(2026, 11, 22, 12, 0, 0)
    const old = new Date(2026, 9, 1, 0, 0, 0)
    const recent = new Date(2026, 11, 20, 0, 0, 0)

    await mkdir(join(root, 'logs', '2026-10-01', 'heap'), { recursive: true })
    await writeFile(join(root, 'logs', '2026-10-01', 'heap', 'old.heapsnapshot'), 'heap')
    await mkdir(join(root, 'logs', '2026-12-20'), { recursive: true })
    await writeFile(join(root, 'logs', '2026-12-20', 'main.jsonl'), 'keep')
    await touch(join(root, 'logs', 'legacy.jsonl'), old)

    await touch(join(root, 'eph-cwd', 'old-thread', 'scratch.txt'), old)
    await touch(join(root, 'eph-cwd', 'recent-thread', 'scratch.txt'), recent)

    await touch(join(root, 'electron', 'Cache', 'data_0'), old)
    await touch(join(root, 'electron', 'Cookies'), old)
    await touch(join(root, 'dev-browser-profile', 'Cookies'), old)

    await touch(join(root, PI_EXTENSIONS_DIRECTORY, '0.1.0', 'cio-core-tools.ts'), old)
    await touch(
      join(root, PI_EXTENSIONS_DIRECTORY, piExtensionVersionSegment('1.2.3'), 'cio-core-tools.ts'),
      old
    )
    await touch(join(root, 'runtime', 'cio-core-tools', 'session-old', 'cio-core-tools.ts'), old)
    await touch(join(root, 'runtime', 'cio-core-tools', 'session-new', 'system-prompt.txt'), recent)
    await touch(join(root, 'runtime', 'cio-providers', 'session-old', 'providers.ts'), old)

    await touch(join(root, 'drivers', 'pi', 'sessions', 'dead.json'), old)
    await writeFile(
      join(root, 'drivers', 'pi', 'sessions', 'dead.json'),
      JSON.stringify({ id: 'dead', threadId: 'thread-dead' })
    )
    await utimes(join(root, 'drivers', 'pi', 'sessions', 'dead.json'), old, old)
    await touch(join(root, 'drivers', 'pi', 'sessions', 'live.json'), old)
    await writeFile(
      join(root, 'drivers', 'pi', 'sessions', 'live.json'),
      JSON.stringify({ id: 'live', threadId: 'thread-live' })
    )
    await utimes(join(root, 'drivers', 'pi', 'sessions', 'live.json'), old, old)
    await touch(join(root, 'drivers', 'pi', 'sessions', 'aux.json'), old)
    await writeFile(
      join(root, 'drivers', 'pi', 'sessions', 'aux.json'),
      JSON.stringify({ id: 'aux' })
    )
    await utimes(join(root, 'drivers', 'pi', 'sessions', 'aux.json'), old, old)

    await touch(join(root, 'provider-accounts', 'containers', 'keep', 'auth.json'), old)
    await touch(join(root, 'speech', 'models', 'keep', 'model.bin'), old)

    const result = await sweepAppRetention({
      configRoot: root,
      currentVersion: '1.2.3',
      retentionDays: 30,
      now: now.getTime(),
      isPackaged: true,
      liveThreadIds: new Set(['thread-live']),
      liveSessionIds: new Set(['live'])
    })

    expect(result.entriesRemoved).toBeGreaterThan(0)
    expect(result.bytesRemoved).toBeGreaterThan(0)
    expect(await exists(join(root, 'logs', '2026-10-01'))).toBe(false)
    expect(await exists(join(root, 'logs', '2026-12-20', 'main.jsonl'))).toBe(true)
    expect(await exists(join(root, 'logs', 'legacy.jsonl'))).toBe(false)
    expect(await exists(join(root, 'eph-cwd', 'old-thread'))).toBe(false)
    expect(await exists(join(root, 'eph-cwd', 'recent-thread', 'scratch.txt'))).toBe(true)
    expect(await exists(join(root, 'electron', 'Cache'))).toBe(false)
    expect(await exists(join(root, 'electron', 'Cookies'))).toBe(true)
    expect(await exists(join(root, 'dev-browser-profile'))).toBe(false)
    expect(await exists(join(root, PI_EXTENSIONS_DIRECTORY, '0.1.0'))).toBe(false)
    expect(
      await exists(join(root, PI_EXTENSIONS_DIRECTORY, piExtensionVersionSegment('1.2.3')))
    ).toBe(true)
    expect(await exists(join(root, 'runtime', 'cio-core-tools', 'session-old'))).toBe(false)
    expect(await exists(join(root, 'runtime', 'cio-core-tools', 'session-new'))).toBe(true)
    expect(await exists(join(root, 'runtime', 'cio-providers', 'session-old'))).toBe(false)
    expect(await exists(join(root, 'drivers', 'pi', 'sessions', 'dead.json'))).toBe(false)
    expect(await exists(join(root, 'drivers', 'pi', 'sessions', 'live.json'))).toBe(true)
    expect(await exists(join(root, 'drivers', 'pi', 'sessions', 'aux.json'))).toBe(false)
    expect(await exists(join(root, 'provider-accounts', 'containers', 'keep', 'auth.json'))).toBe(
      true
    )
    expect(await exists(join(root, 'speech', 'models', 'keep', 'model.bin'))).toBe(true)
  })
})
