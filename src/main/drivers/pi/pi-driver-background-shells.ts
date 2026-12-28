/**
 * Background shell jobs a Pi session is still running.
 *
 * Pi's shell tools normally block until the command ends. The app-owned
 * extension adds a `background` mode that returns immediately and wakes the
 * session when the command finishes; this class mirrors that live set in the
 * driver from the extension's status snapshot. It keeps the harness process
 * resident until the last shell settles, reports the session to the app's
 * update/quit gates, and lists each running command as a background process row.
 */
export interface PiBackgroundShellActivity {
  shellId: string
  pid?: number
  command: string
  cwd?: string
  startedAt: number
}

export interface PiBackgroundShellsHost {
  /** The project working directory for a session, when its client is known. */
  projectPathOf(sessionId: string): string | undefined
  /** Register one running background command with the app process tracker. */
  watchProcess(sessionId: string, pid: number, command: string, cwd: string): void
  /** Drop a finished background command's process row. */
  unwatchProcess(pid: number): void
}

function parseSnapshot(text: unknown): PiBackgroundShellActivity[] | null {
  if (typeof text !== 'string' || text.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const shells = record['shells']
  if (!Array.isArray(shells)) return null
  const activities: PiBackgroundShellActivity[] = []
  for (const value of shells) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = value as Record<string, unknown>
    const shellId = entry['shellId']
    const command = entry['command']
    if (typeof shellId !== 'string' || shellId.length === 0) continue
    if (typeof command !== 'string' || command.length === 0) continue
    const pidValue = entry['pid']
    const pid =
      typeof pidValue === 'number' && Number.isSafeInteger(pidValue) && pidValue > 0
        ? pidValue
        : undefined
    const cwd = typeof entry['cwd'] === 'string' && entry['cwd'] ? entry['cwd'] : undefined
    const startedValue = entry['startedAt']
    const startedAt =
      typeof startedValue === 'number' && Number.isFinite(startedValue) ? startedValue : Date.now()
    activities.push({
      shellId,
      ...(pid === undefined ? {} : { pid }),
      command,
      ...(cwd === undefined ? {} : { cwd }),
      startedAt
    })
  }
  return activities
}

export class PiBackgroundShells {
  /** sessionId -> shellId -> live activity. */
  private readonly sessions = new Map<string, Map<string, PiBackgroundShellActivity>>()

  constructor(private readonly host: PiBackgroundShellsHost) {}

  /** Replace one session's live set from the extension's status snapshot. */
  handleStatus(sessionId: string, statusText: unknown): void {
    const activities = parseSnapshot(statusText)
    if (!activities) return
    const previous = this.sessions.get(sessionId) ?? new Map<string, PiBackgroundShellActivity>()
    const next = new Map<string, PiBackgroundShellActivity>()
    for (const activity of activities) {
      const existing = previous.get(activity.shellId)
      if (existing && existing.pid === activity.pid) {
        next.set(activity.shellId, { ...activity, startedAt: existing.startedAt })
        continue
      }
      if (existing?.pid !== undefined && existing.pid !== activity.pid) {
        this.host.unwatchProcess(existing.pid)
      }
      next.set(activity.shellId, activity)
      if (activity.pid !== undefined) {
        const cwd = activity.cwd ?? this.host.projectPathOf(sessionId) ?? process.cwd()
        this.host.watchProcess(sessionId, activity.pid, activity.command, cwd)
      }
    }
    for (const [shellId, old] of previous) {
      if (next.has(shellId)) continue
      if (old.pid !== undefined) this.host.unwatchProcess(old.pid)
    }
    if (next.size === 0) this.sessions.delete(sessionId)
    else this.sessions.set(sessionId, next)
  }

  /** Whether the session still holds a background command that can wake it. */
  hasSession(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.size ?? 0) > 0
  }

  /** Sessions with at least one live background shell. */
  sessionsWithWork(): string[] {
    return [...this.sessions.keys()]
  }

  /** Forget a session's shells: its process is gone or was stopped. */
  clearSession(sessionId: string): void {
    const active = this.sessions.get(sessionId)
    if (!active) return
    for (const activity of active.values()) {
      if (activity.pid !== undefined) this.host.unwatchProcess(activity.pid)
    }
    this.sessions.delete(sessionId)
  }

  clear(): void {
    for (const sessionId of [...this.sessions.keys()]) this.clearSession(sessionId)
  }
}
