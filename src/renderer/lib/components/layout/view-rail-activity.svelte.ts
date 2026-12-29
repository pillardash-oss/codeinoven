import CioBrowser from '@pdslng/cio-icon/CioBrowser.svelte'
import CioDownload from '@pdslng/cio-icon/CioDownload.svelte'
import CioProjects from '@pdslng/cio-icon/CioProjects.svelte'
import { createSubscriber } from 'svelte/reactivity'
import type { Component } from 'svelte'
import { CONTENT_FAMILY_ICONS } from '$lib/content-view-icons'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import {
  browserDownloads,
  type BrowserDownloadOutstanding
} from '$lib/stores/browser-downloads.svelte'
import { browserAssistant } from '$lib/stores/browser-assistant.svelte'
import type { MediaActivity } from '$shared/media-activity'
import { speechController } from '$lib/speech/speech-controller.svelte'
import { browserAudio } from '$lib/stores/browser-audio.svelte'
import { scopeState } from '$lib/stores/scope.svelte'
import { contentThreadFamily, type ContentThreadFamily } from '$lib/content-view-threads'
import {
  countThreadStates,
  countThreadStatesByGroup,
  emptyThreadStateCounts,
  type ThreadStateCounts
} from '$lib/thread-state-counts'
import { GLOBAL_BROWSER_PROJECT_ID } from '$shared/ipc-contract'
import { notificationPanelState } from '$lib/stores/notification-panel.svelte'
import { temporaryChatUnread } from '$lib/stores/temporary-chat-unread.svelte'
import type { HeaderViewOptionId } from './AppHeaderNavigationController.svelte'

/**
 * Live activity for the primary-view rail.
 *
 * The rail puts the view switcher on its own docked rail, so each view carries
 * only its own family's activity instead of one trigger carrying every family's
 * badges at once. Projects, Threads, Scoped threads and Scope Board are all the
 * project family and therefore share the project badge; Chats and Assistant
 * each carry their own.
 *
 * The Browser is the one view whose badge is not a thread family. A browser tab
 * owns an assistant conversation that is a real thread but is deliberately held
 * out of every list, and the profile keeps downloading after the user leaves the
 * view, so its item reports both ({@link ViewRailActivity.browserAssistant} and
 * {@link ViewRailActivity.browserTransfers}).
 *
 * The figures themselves come from `$lib/thread-state-counts`, the one pass over
 * the one in-memory thread list that also feeds the sidebar's project rows: the
 * rail and a project strip are two views of the same counts, so they can never
 * report different numbers for the same threads.
 */
export type ViewActivityCounts = Record<ContentThreadFamily, ThreadStateCounts>

/**
 * Threads whose unread state comes from a finished side chat rather than from
 * their own run, grouped the way the rail draws them.
 *
 * A side chat never settles its parent thread, so its parent's `read` flag never
 * changes and the family counts cannot see it. The mark is raised by the delivery
 * that arrives while the user is not reading the side-chat panel, and it is
 * cleared when that panel is focused, so the rail has to read the same store the
 * row does instead of asking a notice to stand in for it.
 */
export type ViewTemporaryUnread = Record<ContentThreadFamily, ReadonlySet<string>>

function emptyTemporaryUnread(): Record<ContentThreadFamily, Set<string>> {
  return { projects: new Set(), chats: new Set(), assistant: new Set() }
}

export type ViewBadgeTone = 'working' | 'attention' | 'error' | 'retry'

export interface ViewBadge {
  tone: ViewBadgeTone
  count: number
  /** Accessible label carrying the full family breakdown, not just the shown count. */
  label: string
  /** Family glyph rendered inside the count pill. */
  icon: Component
  /** Exact accents used for unread notification dots. */
  colors?: string[]
}

export interface ViewRailBadges {
  activity: ViewBadge | null
  unread: ViewBadge | null
  /** A browser surface behind this item is playing sound right now. */
  playing: boolean
}

/**
 * Which browser surfaces are playing sound, as one snapshot the rail reads per
 * option. The thread browser reports per family; the global profile reports on
 * its own, because the Browser item owns no thread family.
 */
export interface ViewAudioActivity {
  /** Families whose thread browser is playing sound. */
  families: ReadonlySet<ContentThreadFamily>
  /** Whether the global browser profile is playing sound. */
  global: boolean
}

/** Nothing playing: the shape a caller falls back to when no audio is wired. */
const NO_AUDIO_ACTIVITY: ViewAudioActivity = { families: new Set(), global: false }

/** The three families the rail's badges and labels are keyed by. */
// Each family wears the mark its own view wears, from the one place that holds a
// family's mark, so a badge and the view it counts can never disagree.
const FAMILY_ICONS: Record<ContentThreadFamily, Component> = {
  projects: CioProjects,
  chats: CONTENT_FAMILY_ICONS.chats,
  assistant: CONTENT_FAMILY_ICONS.assistant
}

const FAMILY_NOUN: Record<ContentThreadFamily, string> = {
  projects: 'project thread',
  chats: 'chat',
  assistant: 'assistant thread'
}

/** How often a parked retry wait is re-checked so a reset that falls back
 *  inside the wake window rejoins the working count. */
const RETRY_WINDOW_RECHECK_MS = 60_000
const subscribeToRetryClock = createSubscriber((update) => {
  const timer = window.setInterval(update, RETRY_WINDOW_RECHECK_MS)
  return () => window.clearInterval(timer)
})

/** The family a rail view belongs to. Every project-mode view shares one badge. */
export function viewOptionFamily(optionId: HeaderViewOptionId): ContentThreadFamily {
  if (optionId === 'chats') return 'chats'
  if (optionId === 'assistant') return 'assistant'
  return 'projects'
}

function plural(noun: string, count: number): string {
  return count === 1 ? noun : `${noun}s`
}

/** Tooltip/aria text naming every active group in the family, so a hidden
 *  attention, error or retry group is still reachable from the single pill.
 *
 *  Every group a family can carry is named, failures included: a pill that said
 *  "2 working" over three threads hid the third thread's failure, which is the
 *  one fact the rail exists to surface. */
function familyActivityLabel(family: ContentThreadFamily, activity: ThreadStateCounts): string {
  const noun = FAMILY_NOUN[family]
  const parts: string[] = []
  if (activity.working > 0) {
    parts.push(`${activity.working} ${plural(noun, activity.working)} working`)
  }
  if (activity.attention > 0) {
    parts.push(
      `${activity.attention} ${plural(noun, activity.attention)} need${
        activity.attention === 1 ? 's' : ''
      } attention`
    )
  }
  if (activity.error > 0) {
    parts.push(`${activity.error} ${plural(noun, activity.error)} failed`)
  }
  if (activity.retry > 0) {
    parts.push(`${activity.retry} ${plural(noun, activity.retry)} waiting to retry`)
  }
  return parts.join(', ')
}

/**
 * Thread counts per family, feeding the activity badges on the view rail.
 *
 * One pass over the one in-memory thread list (`scopeState.allScopeThreads`),
 * on the shared state rule, so the rail and the sidebar's project rows report
 * the same figures for the same threads ({@link countThreadStatesByGroup}).
 *
 * Working threads wear the working tone; threads parked on `working-paused`
 * wear the retry tone; threads parked on the user (a permission, question or
 * secret) wear the attention tone, and a failed total wears the error tone. A
 * badge carries its count and never animates, because a running animation keeps
 * the compositor producing frames for as long as it runs, which a parked state
 * can hold open indefinitely. Orchestration children are folded into their
 * coordinator (same rule as the sidebar rows) so a delegated run counts once
 * instead of inflating the total with hidden worker threads. A live-working
 * thread always counts as working, never as attention/retry, so no thread is
 * ever double-counted.
 *
 * The unread axis lives inside the same counts: the mark under the activity pill
 * reads the union of `counts[family].unreadThreadIds` and the notices the bell
 * holds, so the rail and every project strip count the same threads on the same
 * rule.
 */
export class ViewRailActivity {
  mediaFor(
    optionId: HeaderViewOptionId,
    projectBadgeOption: HeaderViewOptionId | null
  ): MediaActivity[] {
    const family = viewOptionFamily(optionId)
    if (optionId !== 'browser' && family === 'projects' && optionId !== projectBadgeOption)
      return []
    const kinds =
      optionId === 'browser'
        ? browserAudio.globalActivities()
        : browserAudio.activitiesForFamily(family)
    const recording = speechController.recordingScope
    const speaking = speechController.speakingScope
    for (const [scope, kind] of [
      [recording, 'microphone'],
      [speaking, 'audio']
    ] as const) {
      if (!scope || scope.kind === 'global') continue
      const browserOwned = browserAssistant.threads.some((thread) => thread.id === scope.threadId)
      const scopeFamily =
        scope.kind === 'project' ? contentThreadFamily({ projectId: scope.projectId }) : 'chats'
      if (
        (optionId === 'browser' ? browserOwned : !browserOwned && scopeFamily === family) &&
        !kinds.includes(kind)
      )
        kinds.push(kind)
    }
    return kinds
  }

  counts: ViewActivityCounts = $derived.by((): ViewActivityCounts => {
    // Re-check on a coarse clock only while a retry deadline is tracked, so a
    // 6h+ parked wait rejoins the count once its reset gets close.
    if (agentRuns.hasPendingRetry) subscribeToRetryClock()
    const counts = countThreadStatesByGroup(scopeState.allScopeThreads, (thread) =>
      contentThreadFamily(thread)
    )
    return {
      projects: counts.get('projects') ?? emptyThreadStateCounts(),
      chats: counts.get('chats') ?? emptyThreadStateCounts(),
      assistant: counts.get('assistant') ?? emptyThreadStateCounts()
    }
  })

  /**
   * A browser tab's assistant conversation, counted apart from every other
   * family.
   *
   * These rows are held out of `scopeState.allScopeThreads` on purpose, so no
   * family badge can ever see them and the Browser item used to report only
   * downloads. A conversation could then sit working, or wait on a question with
   * no card the user could find, while the rail said nothing at all.
   *
   * Counted with the same rules as a family ({@link ViewRailActivity.counts}), so
   * a browser chat and a workspace chat read identically on the rail.
   */
  browserAssistant: ThreadStateCounts = $derived.by((): ThreadStateCounts => {
    // Same retry clock as the family counts: a browser chat parked on a long
    // scheduled retry has to leave this count on its own, without waiting for
    // some other family's row to keep the clock alive.
    if (agentRuns.hasPendingRetry) subscribeToRetryClock()
    return countThreadStates(
      browserAssistant.threads.filter((thread) => !thread.archived),
      Date.now()
    )
  })

  /**
   * The Browser view's own rail activity: the global browser profile's
   * downloads, split into what is transferring and what is waiting.
   *
   * A download is the one thing the browser keeps doing after the user leaves
   * it. The transfer runs on while another view is on screen, and the list that
   * shows it lives inside the view they left, so the rail's Browser item is the
   * only surface that can say a download is still running.
   *
   * Only the running half reaches the rail badge ({@link browserTransferBadge}):
   * a paused download is not movement, and a number that added the two together
   * read as more downloads in flight than there were. Every download, stopped
   * ones included, still appears in the panels that list them.
   *
   * Counted for the global profile, which is the browser the Browser view opens
   * and therefore the exact set its own downloads panel lists: a badge that
   * promised more than the destination shows would be a badge the user cannot
   * act on. The renderer mirror is read directly rather than the browser's
   * runtime, so nothing about the browser itself joins the first-paint chunk.
   */
  browserTransfers: BrowserDownloadOutstanding = $derived(
    browserDownloads.outstandingCounts(GLOBAL_BROWSER_PROJECT_ID)
  )

  /**
   * Browser surfaces playing sound right now, for the rail's speaker mark.
   *
   * A thread browser tab belongs to the conversation that opened it, so the sound
   * rides that conversation's family: a project thread's tab marks the project
   * family, a chat's marks Chats, an assistant task's marks Assistant. The global
   * profile belongs to no thread, so it marks the Browser item on its own.
   */
  audio: ViewAudioActivity = $derived.by(() => ({
    families: browserAudio.familiesPlaying(),
    global: browserAudio.globalIsPlaying()
  }))

  /**
   * Threads a finished side chat left unread, per family.
   *
   * Read straight from the side-chat store, not from the notification panel: a
   * side chat that finishes while the user is on the parent thread raises the
   * row and rail marks without any notice (there is nothing to announce to
   * someone looking at the conversation), so the panel alone left the rail
   * saying nothing about work the row was already flagging.
   */
  temporaryUnread: ViewTemporaryUnread = $derived.by(() => {
    const byFamily = emptyTemporaryUnread()
    for (const thread of temporaryChatUnread.unreadThreads()) {
      byFamily[contentThreadFamily(thread)].add(thread.threadId)
    }
    return byFamily
  })
}

/**
 * The single activity pill a rail view shows, chosen by priority: attention
 * outranks working, which outranks a failure, which outranks a parked retry.
 * Attention is a card only the user can answer, so it can never be hidden behind
 * a number of runs that clear themselves, which is exactly how a waiting thread
 * used to reach the bell and never the rail. Working is what the user asked for;
 * a failure needs them until they act; a retry resolves itself when its window
 * opens. The returned label always carries the family's full breakdown. Returns
 * null when the family is quiet.
 *
 * The review-ready bucket a project strip draws in purple is deliberately not
 * badged here. The rail answers "what wants the user now" across every project
 * at once, and a finished artifact waiting to be read is already announced by
 * that thread's own unread dot (the card that delivered it), so a second badge
 * would report the same landing twice. The strip, which speaks for one project,
 * is where the review trace belongs.
 *
 * The project family spans four views (Projects, Threads, Scoped threads, Scope
 * Board), so its badge rides only one of them at a time: the option the caller
 * resolved as `projectBadgeOption`, which is the live project view when one is
 * shown, or the last project view the user was on when a view that owns another
 * family (Chat, Assistant) or no threads at all (the Browser) is on screen.
 * Chats and Assistant each have a single view and keep their badge there. The
 * Browser owns no listed thread family of its own, so its item reports the tab
 * assistant conversations behind it (see {@link browserAgentBadge}) and falls
 * back to the profile's downloads (see {@link browserTransferBadge}).
 *
 * The speaker mark ({@link ViewRailBadges.playing}) is separate from that pill:
 * it rides the same option the family's badge does, so a view that is working and
 * playing sound shows both without either hiding the other.
 *
 * The unread mark carries the family's unread count, read as the union of the
 * notices the bell holds, the unread rows in the family
 * ({@link ThreadStateCounts.unreadThreadIds}), and the threads a finished side
 * chat left unread ({@link ViewTemporaryUnread}), counted once per thread, so it
 * never counts one thread twice (a settled turn plus the side chat that answered
 * on it) and never hides one of two unread threads behind a maximum.
 */
export function viewBadgesFor(
  optionId: HeaderViewOptionId,
  projectBadgeOption: HeaderViewOptionId | null,
  counts: ViewActivityCounts,
  browserTransfers: BrowserDownloadOutstanding,
  browserAssistantActivity: ThreadStateCounts = emptyThreadStateCounts(),
  audio: ViewAudioActivity = NO_AUDIO_ACTIVITY,
  temporaryUnread: ViewTemporaryUnread | null = null
): ViewRailBadges {
  if (optionId === 'browser') {
    const noticeAttention = notificationPanelState.attentionRailSummary('browser')?.count ?? 0
    const activity = browserAgentBadge({
      ...browserAssistantActivity,
      attention: Math.max(browserAssistantActivity.attention, noticeAttention)
    })
    return {
      activity: activity ?? browserTransferBadge(browserTransfers),
      unread: browserUnreadBadge(browserAssistantActivity),
      playing: audio.global
    }
  }
  const family = viewOptionFamily(optionId)
  if (family === 'projects' && optionId !== projectBadgeOption) {
    return { activity: null, unread: null, playing: false }
  }
  // The project family shares one badge option, so its sound mark rides the same
  // option its activity badge does; Chats and Assistant own their single view.
  const playing = audio.families.has(family)
  const unread = notificationPanelState.unreadRailSummary(family)
  // One thread can be unread in both sources the rail reads (its own completed
  // run, and a side chat that answered on it), and a notice can outlive the row
  // it reported. Only the union by thread id makes the number on the rail the
  // number of unread rows behind it: a maximum of two counts that measure
  // different things both overshot (two notices for one thread) and undershot
  // (one unread row in the slice, one notice for a row outside it).
  const unreadThreadIds = [...counts[family].unreadThreadIds]
  for (const threadId of unread?.threadIds ?? []) {
    if (!unreadThreadIds.includes(threadId)) unreadThreadIds.push(threadId)
  }
  // A finished side chat marks its parent row, never the parent's own `read`
  // flag, so those threads are the one unread state the family counts cannot
  // see. The panel's notices cover the case where the user was somewhere else;
  // this covers the case where they were on the thread and simply not reading
  // the side-chat panel, which raises a row dot and no notice at all.
  for (const threadId of temporaryUnread?.[family] ?? []) {
    if (!unreadThreadIds.includes(threadId)) unreadThreadIds.push(threadId)
  }
  const unreadCount = unreadThreadIds.length
  // The mark reports a state, not a brand: the assistant already says who it is
  // with its own rail icon, so painting the mark with the assistant space colour
  // read as a second, unknown family instead of as unread work. Every rail unread
  // mark therefore wears the canonical unread tone, and the assistant's brand
  // colour stays on the surfaces that identify it (the bell, the panel, the
  // toast). A project or chat mark still carries the accents its notices earned,
  // because that hue is the outcome the notice reports.
  const unreadColors =
    family === 'assistant'
      ? ['var(--color-thread-unread)']
      : (unread?.colors ?? [
          family === 'chats' ? 'var(--color-chat-success)' : 'var(--color-success)'
        ])
  const unreadBadge: ViewBadge | null =
    unreadCount > 0
      ? {
          tone: 'attention',
          count: unreadCount,
          label: `${unreadCount} unread ${FAMILY_NOUN[family]}${unreadCount === 1 ? '' : 's'}`,
          icon: FAMILY_ICONS[family],
          colors: unreadColors
        }
      : null
  const activity = counts[family]
  const icon = FAMILY_ICONS[family]
  /**
   * What the family has waiting on the user, counted over both sources that
   * know about it.
   *
   * The thread counts see the rows the renderer holds, which is a bounded recent
   * slice per project; the durable notices see every thread that is parked on a
   * card, the one fact the rail exists to report. Taking the larger of the two
   * keeps the mark from vanishing when a waiting thread falls outside the slice,
   * which is how a waiting assistant run reached the bell and never the rail.
   */
  const attentionCount = Math.max(
    activity.attention,
    notificationPanelState.attentionRailSummary(family)?.count ?? 0
  )
  // A thread waiting on the user outranks a thread producing work, because
  // working resolves itself and a parked card does not. The rail reports one
  // pill per item, so letting working win hid the wait behind a number the user
  // could not answer: the parked thread then showed only in the bell, however
  // long it waited.
  if (attentionCount > 0) {
    return {
      activity: {
        tone: 'attention',
        count: attentionCount,
        label: familyActivityLabel(family, { ...activity, attention: attentionCount }),
        icon
      },
      unread: unreadBadge,
      playing
    }
  }
  if (activity.working > 0) {
    return {
      activity: {
        tone: 'working',
        count: activity.working,
        label: familyActivityLabel(family, activity),
        icon
      },
      unread: unreadBadge,
      playing
    }
  }
  // A failure outranks a parked retry: a retry resolves itself when its window
  // opens, while a failed thread asked for the user and nothing else will move
  // it. Without this branch a family whose only news was a failure wore no pill
  // at all, so a provider error sat on the rail looking like a quiet view.
  if (activity.error > 0) {
    return {
      activity: {
        tone: 'error',
        count: activity.error,
        label: familyActivityLabel(family, activity),
        icon
      },
      unread: unreadBadge,
      playing
    }
  }
  if (activity.retry > 0) {
    return {
      activity: {
        tone: 'retry',
        count: activity.retry,
        label: familyActivityLabel(family, activity),
        icon
      },
      unread: unreadBadge,
      playing
    }
  }
  return { activity: null, unread: unreadBadge, playing }
}

/**
 * The Browser item's badge for the tab assistant conversations it owns.
 *
 * A conversation waiting on the user outranks one that is working, because
 * working is self-resolving while a question only clears when someone answers
 * it. It outranks the transfer badge too: a conversation blocked on the user is
 * the one thing on this view that time alone does not clear, so it is the one
 * thing the badge must not hide behind a download count.
 */
function browserAgentBadge(activity: ThreadStateCounts): ViewBadge | null {
  if (activity.attention > 0) {
    return {
      tone: 'attention',
      count: activity.attention,
      label: browserAssistantLabel(activity.attention, activity.attention === 1 ? 'needs' : 'need'),
      icon: CioBrowser
    }
  }
  if (activity.working > 0) {
    return {
      tone: 'working',
      count: activity.working,
      label: browserAssistantLabel(activity.working, activity.working === 1 ? 'is' : 'are'),
      icon: CioBrowser
    }
  }
  if (activity.error > 0) {
    return {
      tone: 'error',
      count: activity.error,
      label: browserAssistantLabel(activity.error, 'failed'),
      icon: CioBrowser
    }
  }
  if (activity.retry > 0) {
    return {
      tone: 'retry',
      count: activity.retry,
      label: browserAssistantLabel(
        activity.retry,
        activity.retry === 1 ? 'is waiting to retry' : 'are waiting to retry'
      ),
      icon: CioBrowser
    }
  }
  return null
}

/** The Browser item's unread mark for its tab assistant conversations.
 *
 * The unread state comes from the same two sources every family uses: the live
 * conversation rows ({@link ThreadStateCounts.unreadThreadIds}) and the durable
 * notices the bell holds, counted once per thread. The badge uses the Browser
 * item's own icon so an unread browser conversation reads as browser work, never
 * as a project. */
function browserUnreadBadge(activity: ThreadStateCounts): ViewBadge | null {
  const notices = notificationPanelState.unreadRailSummary('browser')
  const threadIds = [...activity.unreadThreadIds]
  for (const threadId of notices?.threadIds ?? []) {
    if (!threadIds.includes(threadId)) threadIds.push(threadId)
  }
  const count = threadIds.length
  if (count === 0) return null
  return {
    tone: 'attention',
    count,
    label: `${count} unread browser chat${count === 1 ? '' : 's'}`,
    icon: CioBrowser,
    colors: notices?.colors ?? ['var(--color-success)']
  }
}
/** Tooltip/aria text for a browser tab's assistant conversations: how many of
 *  them, and what they are doing. */
function browserAssistantLabel(count: number, verb: string): string {
  const head = count === 1 ? '1 browser chat' : `${count} browser chats`
  return `${head} ${verb}`
}

/**
 * The Browser item's badge: only the profile's downloads that are transferring
 * bytes right now.
 *
 * A paused or interrupted download is outstanding, but the rail speaks for what
 * is happening, not for what is waiting. Counting stopped downloads here made the
 * badge claim five downloads were running when two were moving and three were
 * paused, so the number on the rail now matches exactly what is moving. The
 * surfaces that list downloads still show every one of them, stopped included.
 *
 * It stays up while the Browser is the view on screen, exactly as a thread
 * family's badge does: a download outlives the visit, and the rail is what says
 * the browser is still busy once the user looks away.
 */
function browserTransferBadge(transfers: BrowserDownloadOutstanding): ViewBadge | null {
  if (transfers.running === 0) return null
  return {
    tone: 'working',
    count: transfers.running,
    label: browserTransferLabel(transfers.running),
    icon: CioDownload
  }
}

/** Tooltip/aria text for the Browser badge: how many downloads are transferring.
 *  Stopped ones are left out, so the badge never reads as more than is moving. */
function browserTransferLabel(running: number): string {
  return running === 1
    ? '1 browser download in progress'
    : `${running} browser downloads in progress`
}
