import { createHash } from 'crypto'
import type { StorageEngine } from '../../storage/storage-engine'
import type { PersistentCliSession } from './persistent-cli-types'

export function cliProjectPathHash(projectPath: string): string {
  return createHash('sha256').update(projectPath).digest('hex')
}

export function cliSessionPath(driverId: string, sessionId: string): string {
  return `drivers/${driverId}/sessions/${sessionId}.json`
}

/**
 * Per-thread index of the session records a driver holds.
 *
 * Session records are large (they carry the whole transcript), and a driver can
 * hold thousands of them. Looking a thread's sessions up by scanning every record
 * read gigabytes of JSON just to find a handful of files, which made harness
 * switches and thread deletion take tens of seconds. The index keeps that lookup
 * proportional to the sessions the thread actually has.
 */
export function cliThreadSessionsPath(driverId: string, threadId: string): string {
  return `drivers/${driverId}/thread-sessions/${threadId}.json`
}

interface CliThreadSessionIndex {
  sessionIds: string[]
}

/** Session ids in a thread's index, or null when no index has been written yet. */
export async function listCliThreadSessionIds(
  storage: StorageEngine,
  driverId: string,
  threadId: string
): Promise<string[] | null> {
  try {
    const stored = await storage.read<CliThreadSessionIndex | string[]>(
      cliThreadSessionsPath(driverId, threadId)
    )
    if (stored === null) return null
    const ids = Array.isArray(stored) ? stored : stored.sessionIds
    if (!Array.isArray(ids)) return []
    return ids.filter((id): id is string => typeof id === 'string')
  } catch {
    return null
  }
}

/** Add one session record to its thread's index. Best-effort and idempotent. */
export async function addCliSessionToThreadIndex(
  storage: StorageEngine,
  driverId: string,
  threadId: string,
  sessionId: string
): Promise<void> {
  try {
    const existing = (await listCliThreadSessionIds(storage, driverId, threadId)) ?? []
    if (existing.includes(sessionId)) return
    existing.push(sessionId)
    await storage.write(cliThreadSessionsPath(driverId, threadId), {
      sessionIds: existing
    } satisfies CliThreadSessionIndex)
  } catch {
    // The index is an optimisation; a failed write must never fail a turn.
  }
}

/** Remove one session record from its thread's index. Best-effort. */
export async function removeCliSessionFromThreadIndex(
  storage: StorageEngine,
  driverId: string,
  threadId: string,
  sessionId: string
): Promise<void> {
  try {
    const existing = await listCliThreadSessionIds(storage, driverId, threadId)
    if (!existing || !existing.includes(sessionId)) return
    const remaining = existing.filter((id) => id !== sessionId)
    await storage.write(cliThreadSessionsPath(driverId, threadId), {
      sessionIds: remaining
    } satisfies CliThreadSessionIndex)
  } catch {
    // Best-effort cleanup.
  }
}

/** Drop a whole thread's index once the thread is gone. Best-effort. */
export async function removeCliThreadSessionIndex(
  storage: StorageEngine,
  driverId: string,
  threadId: string
): Promise<void> {
  try {
    await storage.remove(cliThreadSessionsPath(driverId, threadId))
  } catch {
    // Best-effort cleanup.
  }
}

export async function requireCliSession(
  storage: StorageEngine,
  driverId: string,
  cache: Map<string, PersistentCliSession>,
  projectPath: string,
  sessionId: string
): Promise<PersistentCliSession> {
  const expectedHash = cliProjectPathHash(projectPath)
  const cached = cache.get(sessionId)
  const session =
    cached ?? (await storage.read<PersistentCliSession>(cliSessionPath(driverId, sessionId)))
  if (!session || session.projectPathHash !== expectedHash) {
    throw new Error(`CLI session is unavailable: ${sessionId}`)
  }
  cache.set(sessionId, session)
  return session
}

export async function persistCliSession(
  storage: StorageEngine,
  driverId: string,
  session: PersistentCliSession
): Promise<void> {
  session.updatedAt = Date.now()
  await storage.write(cliSessionPath(driverId, session.id), session)
  if (session.threadId) {
    await addCliSessionToThreadIndex(storage, driverId, session.threadId, session.id)
  }
}

/**
 * The most recent session record for a thread in this project, or null.
 *
 * Reads the thread's index when one exists, so the lookup touches only the
 * thread's own sessions. Legacy stores without an index still get the full scan,
 * which also builds the index for every matching session it finds so the next
 * lookup is cheap.
 */
export async function findLatestThreadCliSession(
  storage: StorageEngine,
  driverId: string,
  projectPath: string,
  threadId: string
): Promise<PersistentCliSession | null> {
  const hash = cliProjectPathHash(projectPath)
  const indexed = await listCliThreadSessionIds(storage, driverId, threadId)
  if (indexed) {
    let latest: PersistentCliSession | null = null
    for (const sessionId of indexed) {
      try {
        const session = await storage.read<PersistentCliSession>(
          cliSessionPath(driverId, sessionId)
        )
        if (!session || session.threadId !== threadId || session.projectPathHash !== hash) continue
        if (!latest || session.updatedAt > latest.updatedAt) latest = session
      } catch {
        continue
      }
    }
    return latest
  }
  let names: string[]
  try {
    names = await storage.list(`drivers/${driverId}/sessions`)
  } catch {
    return null
  }
  let latest: PersistentCliSession | null = null
  const matched: string[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const session = await storage.read<PersistentCliSession>(
        `drivers/${driverId}/sessions/${name}`
      )
      if (!session || session.threadId !== threadId || session.projectPathHash !== hash) continue
      matched.push(session.id)
      if (!latest || session.updatedAt > latest.updatedAt) latest = session
    } catch {
      continue
    }
  }
  if (matched.length > 0) {
    await storage
      .write(cliThreadSessionsPath(driverId, threadId), {
        sessionIds: matched
      } satisfies CliThreadSessionIndex)
      .catch(() => undefined)
  }
  return latest
}
