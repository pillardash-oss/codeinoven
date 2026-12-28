import { APP_SLUG } from '$shared/brand'

const STORAGE_KEY = `${APP_SLUG}.githubStarNudge.v1`

/** Prompts needed before the star nudge is first offered. */
export const STAR_NUDGE_PROMPT_TARGET = 10

/** Prompted time needed before the star nudge is first offered. */
export const STAR_NUDGE_PROMPTED_MS_TARGET = 30 * 60 * 1000

/** How long "Remind me in 2 days" and any dismissal postpones the next ask. */
export const STAR_NUDGE_SNOOZE_MS = 2 * 24 * 60 * 60 * 1000

/**
 * A prompted session ends after this much quiet. Time only counts from the first
 * prompt onward, and an app left open with no activity stops counting, so simply
 * leaving the window open never reaches the threshold.
 */
const PROMPT_ENGAGEMENT_IDLE_MS = 5 * 60 * 1000

/** Cadence of the prompted-time clock while the renderer is alive. */
const TICK_MS = 5_000

/** How many ticks between durable writes of accumulated prompted time. */
const PERSIST_EVERY_TICKS = 6

interface StoredStarNudgeState {
  promptCount: number
  promptedMs: number
  remindAt: number | null
  starredAt: number | null
}

function freshState(): StoredStarNudgeState {
  return { promptCount: 0, promptedMs: 0, remindAt: null, starredAt: null }
}

/** A finite, non-negative integer, ignoring corrupt stored values. */
function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

function optionalTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function loadState(): StoredStarNudgeState {
  if (typeof window === 'undefined') return freshState()
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return freshState()
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return freshState()
    const record = parsed as Record<string, unknown>
    return {
      promptCount: nonNegativeInt(record.promptCount),
      promptedMs: Math.min(nonNegativeInt(record.promptedMs), STAR_NUDGE_PROMPTED_MS_TARGET),
      remindAt: optionalTimestamp(record.remindAt),
      starredAt: optionalTimestamp(record.starredAt)
    }
  } catch {
    // Corrupt or unavailable storage must not stop the app from running.
    return freshState()
  }
}

/**
 * The one-time support nudge asking the user to star the project on GitHub.
 *
 * Prompting is the signal: prompts are counted by the composer, and time is
 * credited only while a prompted session is active and the renderer is visible.
 * Once the user has either prompted ten turns or prompted for thirty minutes,
 * the dialog opens. Opening the star page marks the ask answered for good; every
 * other close path postpones it for two days.
 */
export class GitHubStarNudgeStore {
  /** Whether the nudge dialog should be on screen. */
  open = $state(false)

  #promptCount = $state(0)
  #promptedMs = $state(0)
  #remindAt = $state<number | null>(null)
  #starredAt = $state<number | null>(null)

  #active = false
  #lastActivityAt = 0
  #lastTickAt = 0
  #ticksSincePersist = 0
  #dirty = false
  #initialized = false
  #timer: ReturnType<typeof setInterval> | null = null

  constructor(initial: StoredStarNudgeState = loadState()) {
    this.#promptCount = initial.promptCount
    this.#promptedMs = initial.promptedMs
    this.#remindAt = initial.remindAt
    this.#starredAt = initial.starredAt
  }

  get promptCount(): number {
    return this.#promptCount
  }

  get promptedMs(): number {
    return this.#promptedMs
  }

  get remindAt(): number | null {
    return this.#remindAt
  }

  get starredAt(): number | null {
    return this.#starredAt
  }

  /**
   * Start the prompted-time clock and activity listeners.
   *
   * Idempotent so an app remount cannot attach duplicate listeners or timers.
   * Returns the cleanup that stops both.
   */
  init(now: number = Date.now()): () => void {
    if (this.#initialized) return () => undefined
    this.#initialized = true
    this.#lastTickAt = now

    const onActivity = (): void => this.#markActivity(Date.now())
    const onVisibilityChange = (): void => {
      const at = Date.now()
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.#tick(at)
        this.#active = false
        this.#persist()
      } else {
        this.#lastTickAt = at
      }
    }
    const onPageHide = (): void => {
      this.#flush()
      this.#persist()
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', onActivity, { capture: true, passive: true })
      window.addEventListener('keydown', onActivity, { capture: true })
      window.addEventListener('pagehide', onPageHide)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    this.#timer = setInterval(() => this.#tick(Date.now()), TICK_MS)
    this.#evaluate(now)

    return () => {
      if (this.#timer !== null) clearInterval(this.#timer)
      this.#timer = null
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerdown', onActivity, { capture: true })
        window.removeEventListener('keydown', onActivity, { capture: true })
        window.removeEventListener('pagehide', onPageHide)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      this.#flush()
      this.#persist()
      this.#initialized = false
    }
  }

  /** Record one user prompt from the composer and offer the nudge when due. */
  recordPrompt(now: number = Date.now()): void {
    if (this.#starredAt !== null) return
    this.#tick(now)
    this.#promptCount += 1
    this.#active = true
    this.#lastActivityAt = now
    this.#lastTickAt = now
    this.#dirty = true
    this.#persist()
    this.#evaluate(now)
  }

  /** Any non-star dismissal: close now and ask again in two days. */
  remindLater(now: number = Date.now()): void {
    this.open = false
    this.#active = false
    this.#remindAt = now + STAR_NUDGE_SNOOZE_MS
    this.#dirty = true
    this.#persist()
  }

  /** The user headed to GitHub to star the project: never ask again. */
  markStarred(now: number = Date.now()): void {
    this.open = false
    this.#active = false
    this.#starredAt = now
    this.#remindAt = null
    this.#dirty = true
    this.#persist()
  }

  #markActivity(now: number): void {
    if (this.#starredAt !== null || this.open) return
    if (this.#promptCount === 0 && this.#promptedMs === 0) return
    this.#tick(now)
    this.#active = true
    this.#lastActivityAt = now
    this.#lastTickAt = now
  }

  #flush(): void {
    if (
      this.#active &&
      this.#starredAt === null &&
      !this.open &&
      typeof document !== 'undefined' &&
      document.visibilityState !== 'hidden'
    ) {
      const now = Date.now()
      const activeUntil = this.#lastActivityAt + PROMPT_ENGAGEMENT_IDLE_MS
      this.#creditSpan(this.#lastTickAt, Math.min(now, activeUntil))
      this.#lastTickAt = now
    }
  }

  #tick(now: number): void {
    const last = this.#lastTickAt
    if (now <= last) {
      this.#lastTickAt = now
      return
    }
    this.#lastTickAt = now
    if (
      this.#active &&
      this.#starredAt === null &&
      !this.open &&
      !(typeof document !== 'undefined' && document.visibilityState === 'hidden')
    ) {
      const activeUntil = this.#lastActivityAt + PROMPT_ENGAGEMENT_IDLE_MS
      this.#creditSpan(last, Math.min(now, activeUntil))
      if (now >= activeUntil) this.#active = false
    }
    this.#ticksSincePersist += 1
    if (this.#dirty && this.#ticksSincePersist >= PERSIST_EVERY_TICKS) {
      this.#ticksSincePersist = 0
      this.#persist()
    }
    this.#evaluate(now)
  }

  /** Credit the prompted slice from `from` to `until`, capped at the target. */
  #creditSpan(from: number, until: number): void {
    if (until <= from) return
    const next = Math.min(STAR_NUDGE_PROMPTED_MS_TARGET, this.#promptedMs + (until - from))
    if (next === this.#promptedMs) return
    this.#promptedMs = next
    this.#dirty = true
  }

  #evaluate(now: number): void {
    if (this.#starredAt !== null || this.open) return
    const reached =
      this.#promptCount >= STAR_NUDGE_PROMPT_TARGET ||
      this.#promptedMs >= STAR_NUDGE_PROMPTED_MS_TARGET
    if (!reached) return
    if (this.#remindAt !== null && now < this.#remindAt) return
    this.open = true
    this.#active = false
  }

  #persist(): void {
    if (typeof window === 'undefined') return
    this.#dirty = false
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          promptCount: this.#promptCount,
          promptedMs: this.#promptedMs,
          remindAt: this.#remindAt,
          starredAt: this.#starredAt
        } satisfies StoredStarNudgeState)
      )
    } catch {
      // The nudge is optional; unavailable storage must not break the UI.
    }
  }
}

export const githubStarNudge = new GitHubStarNudgeStore()
