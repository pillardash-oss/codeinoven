import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
const subscribe = vi.hoisted(() => vi.fn())
/**
 * The assistant store the panel reads its own rows from, held hoisted so a test
 * can hand it a missed fire or a parked unattended run. The panel imports it
 * directly, and a per-test module reset would otherwise hand the assertion a
 * different object than the one the store talks to.
 */
const assistantStore = vi.hoisted(() => ({
  missedRuns: [] as unknown[],
  recentBackgroundRuns: [] as unknown[],
  spaceColor: null as string | null,
  assistants: [] as unknown[],
  dismissBackgroundRun: vi.fn()
}))

vi.mock('$lib/ipc.svelte', () => ({ invoke, subscribe }))
vi.mock('$lib/stores/assistants.svelte', () => ({ assistants: assistantStore }))

import { APP_SLUG } from '$shared/brand'
import {
  backgroundRunNotificationKind,
  notificationMatchesSubFilter
} from '$lib/stores/notification-panel.svelte'
import { ASSISTANT_SPACE_ID, GLOBAL_BROWSER_PROJECT_ID, INBOX_PROJECT_ID } from '$shared/types'
import type { AgentNotificationPayload } from '$shared/ipc-contract'
import type { Thread } from '$shared/types'

// Type-only, derived from the singleton: the state class is deliberately not
// exported, so each test gets a fresh instance by re-evaluating the module
// rather than sharing one that leaks notifications (and, worse, tombstones)
// between cases.
type PanelState = (typeof import('$lib/stores/notification-panel.svelte'))['notificationPanelState']

/**
 * The id a live delivery and thread-state hydration both derive for the same
 * failed thread. They are the same by construction (project, thread, status and
 * last update), which is what lets one tombstone stop both paths.
 */
const FAILED_ENTRY_ID = `${APP_SLUG}-project-1-thread-1-failed-100`

function payload(
  id: string,
  overrides: Partial<AgentNotificationPayload> = {}
): AgentNotificationPayload {
  return {
    id,
    kind: 'completed',
    title: 'Done',
    body: 'Finished the thing.',
    projectId: 'project-1',
    threadId: 'thread-1',
    source: 'project',
    projectName: 'CodeInOven',
    ...overrides
  }
}

function thread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: 'thread-1',
    projectId: 'project-1',
    providerId: 'pi',
    title: 'Thread',
    titleSource: 'default',
    status: 'failed',
    pinned: false,
    archived: false,
    read: false,
    createdAt: 1,
    updatedAt: 100,
    lastActivity: 100,
    workingDirectory: '',
    ...overrides
  } as Thread
}

let panel: PanelState

beforeEach(async () => {
  invoke.mockReset()
  invoke.mockResolvedValue(undefined)
  vi.resetModules()
  assistantStore.missedRuns = []
  assistantStore.recentBackgroundRuns = []
  const { notificationPanelState } = await import('$lib/stores/notification-panel.svelte')
  panel = notificationPanelState
})

describe('dismissing a notification', () => {
  it('retires the panel entry and tells the durable store', () => {
    panel.add(payload('a'))
    expect(panel.totalCount).toBe(1)

    panel.dismiss('a')

    expect(panel.totalCount).toBe(0)
    expect(invoke).toHaveBeenCalledWith('notification:dismissInbox', 'a')
  })

  it('leaves the panel alone when only the toast expires', () => {
    // The agent-notification toast used to pass `onDismiss: () => dismiss(id)`,
    // so sonner's own expiry retired the panel entry too. Nothing in the toast
    // path dismisses now, so the panel entry outlives its toast.
    panel.add(payload('a'))
    expect(invoke).not.toHaveBeenCalledWith('notification:dismissInbox', 'a')
  })

  it('does not rebuild a dismissed entry from thread-state hydration', () => {
    panel.add(payload(FAILED_ENTRY_ID, { kind: 'error' }))
    panel.dismiss(FAILED_ENTRY_ID)

    // A thread row that still says `failed` is exactly what hydration rebuilds
    // from, so a dismissed failure used to reappear on the next scope load.
    panel.hydrateFromThreads([thread()], [])

    expect(panel.totalCount).toBe(0)
  })

  it('refuses a re-delivery of a dismissed id', () => {
    panel.add(payload('a'))
    panel.dismiss('a')
    panel.add(payload('a'))
    expect(panel.totalCount).toBe(0)
  })

  it('clears the failed status an error notice reported', async () => {
    invoke.mockImplementation((channel: string) => {
      if (channel === 'thread:get') return Promise.resolve(thread({ sessionId: 'session-1' }))
      return Promise.resolve(undefined)
    })
    panel.add(payload(FAILED_ENTRY_ID, { kind: 'error' }))

    panel.dismiss(FAILED_ENTRY_ID)

    expect(panel.totalCount).toBe(0)
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        'agent:dismissSessionError',
        'project-1',
        'thread-1',
        'session-1'
      )
    )
  })

  it('leaves a side chat error out of its parent thread', () => {
    panel.add(
      payload('side-error', {
        kind: 'error',
        source: 'temporary-chat',
        temporaryChatId: 'temp-1'
      })
    )

    panel.dismiss('side-error')

    expect(panel.totalCount).toBe(0)
    expect(invoke).not.toHaveBeenCalledWith('agent:dismissSessionError', expect.anything())
    expect(invoke).not.toHaveBeenCalledWith('thread:get', expect.anything(), expect.anything())
  })

  it('does not clear a failure just because its thread was opened', () => {
    panel.add(payload(FAILED_ENTRY_ID, { kind: 'error' }))

    panel.acknowledgeOpenThread(thread())

    expect(panel.totalCount).toBe(0)
    expect(invoke).not.toHaveBeenCalledWith('agent:dismissSessionError', expect.anything())
  })
})

describe('bulk dismissal', () => {
  it('clears everything and asks the store to clear without a family', () => {
    panel.add(payload(FAILED_ENTRY_ID, { kind: 'error' }))
    panel.add(payload('assistant', { projectId: ASSISTANT_SPACE_ID, source: 'assistant' }))

    panel.dismissAll()

    expect(panel.totalCount).toBe(0)
    expect(invoke).toHaveBeenCalledWith('notification:clearInbox')
    panel.hydrateFromThreads([thread()], [])
    expect(panel.totalCount).toBe(0)
  })
})

describe('the filters', () => {
  it('open on All, because one list holds every kind and family now', () => {
    expect(panel.subFilter).toBe('all')
    expect(panel.sourceFilter).toBe('all')
  })

  it('narrow the list to one family without losing its kind filter', () => {
    panel.add(payload('project', { kind: 'completed' }))
    panel.add(payload('chat', { projectId: INBOX_PROJECT_ID, source: 'chat' }))
    panel.add(payload('assistant', { projectId: ASSISTANT_SPACE_ID, source: 'assistant' }))

    panel.setSourceFilter('projects')
    expect(panel.visible.map((n) => n.id)).toEqual(['project'])
    expect(panel.count('done')).toBe(1)

    panel.setSourceFilter('assistants')
    expect(panel.visible.map((n) => n.id)).toEqual(['assistant'])

    // Every family answers to All again, and resetting returns both narrowings.
    panel.setSubFilter('attention')
    panel.resetFilters()
    expect(panel.visible).toHaveLength(3)
    expect(panel.subFilter).toBe('all')
    expect(panel.sourceFilter).toBe('all')
  })

  it('keep browser assistant notices out of the project family and in their own', () => {
    panel.add(payload('browser', { source: 'browser', projectId: GLOBAL_BROWSER_PROJECT_ID }))
    panel.add(payload('project', { kind: 'completed' }))

    panel.setSourceFilter('projects')
    expect(panel.visible.map((n) => n.id)).toEqual(['project'])
    expect(panel.browserNotifications).toHaveLength(1)

    panel.setSourceFilter('browser')
    expect(panel.visible.map((n) => n.id)).toEqual(['browser'])
    expect(panel.unreadRailSummary('browser')?.count).toBe(1)
  })

  it('route a browser completion to the browser rail, never the project rail', () => {
    panel.add(payload('browser', { source: 'browser', projectId: GLOBAL_BROWSER_PROJECT_ID }))

    expect(panel.unreadRailSummary('projects')).toBeNull()
    expect(panel.unreadRailSummary('chats')).toBeNull()
    expect(panel.unreadRailSummary('assistant')).toBeNull()
    expect(panel.unreadRailSummary('browser')).toEqual({
      count: 1,
      threadIds: ['thread-1'],
      label: '1 unread browser chat',
      colors: ['var(--color-success)']
    })
  })

  it('classify a legacy project-sourced browser notice by its browser project id', () => {
    panel.add(payload('legacy-browser', { projectId: GLOBAL_BROWSER_PROJECT_ID }))

    expect(panel.unreadRailSummary('projects')).toBeNull()
    expect(panel.unreadRailSummary('browser')?.count).toBe(1)
  })

  it('leave the assistant ledger rows out of the project and chat families', async () => {
    const { assistants } = await import('$lib/stores/assistants.svelte')
    const mocked = assistants as unknown as {
      missedRuns: Array<{ id: string; dueAt: number }>
    }
    mocked.missedRuns = [{ id: 'missed-1', dueAt: 50 }]

    expect(panel.count('attention')).toBe(1)

    panel.setSourceFilter('projects')
    expect(panel.visibleMissedRuns).toEqual([])
    expect(panel.count('attention')).toBe(0)

    panel.setSourceFilter('assistants')
    expect(panel.visibleMissedRuns).toHaveLength(1)
  })

  it('count a failure under Attention, so there is no separate Issues filter', () => {
    panel.add(payload('failed', { kind: 'error' }))
    panel.add(payload('parked', { kind: 'attention' }))
    panel.add(payload('settled', { kind: 'completed' }))

    expect(panel.count('attention')).toBe(2)
    expect(notificationMatchesSubFilter('error', 'attention')).toBe(true)
    expect(notificationMatchesSubFilter('completed', 'attention')).toBe(false)
  })

  it('count a side chat response under Done', () => {
    expect(notificationMatchesSubFilter('chat-completed', 'done')).toBe(true)
    expect(notificationMatchesSubFilter('completed', 'done')).toBe(true)
    expect(notificationMatchesSubFilter('spec', 'done')).toBe(false)
  })

  it('keep the app error log out of every notification filter', () => {
    panel.add(payload('failed', { kind: 'error' }))

    expect(notificationMatchesSubFilter('error', 'exceptions')).toBe(false)
    expect(panel.count('exceptions')).toBe(0)
  })

  it('collects a waiting notice from every family into one list', () => {
    panel.add(payload('project', { kind: 'attention' }))
    panel.add(payload('chat', { kind: 'attention', projectId: INBOX_PROJECT_ID, source: 'chat' }))
    panel.add(
      payload('assistant', {
        kind: 'attention',
        projectId: ASSISTANT_SPACE_ID,
        source: 'assistant'
      })
    )
    panel.add(payload('settled', { kind: 'completed' }))

    expect(new Set(panel.attentionNotifications.map((n) => n.id))).toEqual(
      new Set(['project', 'chat', 'assistant'])
    )
    expect(panel.attentionCount).toBe(3)
  })

  it('drops the unattended runs a run row already stands for', async () => {
    const { assistants } = await import('$lib/stores/assistants.svelte')
    const mocked = assistants as unknown as {
      recentBackgroundRuns: Array<{ runThreadId: string; outcome?: string }>
    }
    mocked.recentBackgroundRuns = [
      { runThreadId: 'noticed', outcome: 'parked' },
      { runThreadId: 'parked', outcome: 'parked' },
      { runThreadId: 'settled', outcome: 'completed' }
    ]
    panel.add(payload('notice', { kind: 'attention', threadId: 'noticed' }))

    expect(panel.attentionBackgroundRuns.map((run) => run.runThreadId)).toEqual(['parked'])
    expect(panel.attentionCount).toBe(2)
  })

  it('never counts a still-running unattended run as attention', async () => {
    const { assistants } = await import('$lib/stores/assistants.svelte')
    const mocked = assistants as unknown as {
      recentBackgroundRuns: Array<{ runThreadId: string; outcome?: string }>
    }
    mocked.recentBackgroundRuns = [{ runThreadId: 'running' }]

    expect(backgroundRunNotificationKind(undefined)).toBe('working')
    expect(panel.attentionBackgroundRuns).toEqual([])
    expect(panel.attentionCount).toBe(0)
    expect(panel.visibleBackgroundRuns.map((run) => run.runThreadId)).toEqual(['running'])
  })
})

describe('acknowledging the thread the user opened', () => {
  it('retires every entry the thread carried, durably', () => {
    const attentionId = `${APP_SLUG}-project-1-thread-1-awaiting_approval-100`
    panel.add(payload(attentionId, { kind: 'attention' }))
    panel.add(payload('other', { kind: 'attention', threadId: 'thread-2' }))

    panel.acknowledgeOpenThread(thread({ status: 'awaiting_approval', read: true }))

    expect(panel.attentionNotifications.map((n) => n.id)).toEqual(['other'])
    expect(invoke).toHaveBeenCalledWith('notification:dismissInbox', attentionId)
  })

  it('acknowledges the unattended run that executed on that thread', async () => {
    const { assistants } = await import('$lib/stores/assistants.svelte')
    const mocked = assistants as unknown as {
      recentBackgroundRuns: Array<{ runThreadId: string }>
      dismissBackgroundRun: ReturnType<typeof vi.fn>
    }
    mocked.recentBackgroundRuns = [{ runThreadId: 'run-1' }]

    panel.acknowledgeOpenThread(thread({ id: 'run-1', read: true }))

    expect(mocked.dismissBackgroundRun).toHaveBeenCalledWith('run-1')
  })

  it('never rebuilds a read thread from thread-state hydration', () => {
    // A parked thread the user already read is live state on its own row; it
    // must not come back to the panel on the next scope load or launch.
    panel.hydrateFromThreads([thread({ status: 'awaiting_approval', read: true })], [])
    expect(panel.attentionNotifications).toEqual([])
  })
})

describe('restoring the durable inbox', () => {
  it('adopts restored entries and their tombstones', async () => {
    invoke.mockResolvedValue({
      notifications: [{ ...payload('kept'), timestamp: 50 }],
      dismissed: ['gone']
    })

    await panel.restoreFromStore()

    expect(panel.totalCount).toBe(1)
    expect(panel.projectNotifications.map((n) => n.id)).toEqual(['kept'])
    // The tombstone has to seed the live guard too, or a re-delivery would
    // resurrect what the user retired in the previous session.
    panel.add(payload('gone'))
    expect(panel.totalCount).toBe(1)
  })

  it('skips an entry the snapshot both lists and tombstones', async () => {
    invoke.mockResolvedValue({
      notifications: [{ ...payload('a'), timestamp: 50 }],
      dismissed: ['a']
    })

    await panel.restoreFromStore()

    expect(panel.totalCount).toBe(0)
  })

  it('does not double an entry the thread-state hydration already rebuilt', async () => {
    // Hydration and the store both build the failed-thread entry; ids are
    // deterministic, so the two must converge on one row.
    panel.hydrateFromThreads([thread()], [])
    invoke.mockResolvedValue({
      notifications: [{ ...payload(FAILED_ENTRY_ID, { kind: 'error' }), timestamp: 50 }],
      dismissed: []
    })

    await panel.restoreFromStore()

    expect(panel.totalCount).toBe(1)
  })

  it('leaves the panel usable when the inbox cannot be read', async () => {
    invoke.mockRejectedValue(new Error('no store'))
    await expect(panel.restoreFromStore()).resolves.toBeUndefined()
    expect(panel.totalCount).toBe(0)
  })
})

describe('naming an assistant failure', () => {
  it('names the assistant a failed run of its Getting started host belongs to', async () => {
    const { assistants } = await import('$lib/stores/assistants.svelte')
    assistants.assistants = [{ id: 'assistant-1', name: 'Slack digest' }] as never
    const setupTask = thread({
      id: 'task-setup',
      projectId: ASSISTANT_SPACE_ID,
      title: 'Getting started',
      assistantGettingStarted: true,
      assistantId: 'assistant-1',
      status: 'completed'
    })
    const run = thread({
      id: 'run-1',
      projectId: ASSISTANT_SPACE_ID,
      title: 'Run · 1 Jan',
      assistantTaskId: 'task-setup',
      assistantId: 'assistant-1',
      status: 'failed',
      updatedAt: 200
    })

    panel.hydrateFromThreads([setupTask, run], [])

    // "Assistant hit an error" said nothing about what failed, and the run's own
    // "Getting started" host title is an authoring thread, not a job.
    expect(panel.assistantNotifications.map((n) => n.title)).toEqual(['Slack digest hit an error'])
  })

  it('names the task a failed run ran when it is not an authoring host', () => {
    const task = thread({
      id: 'task-1',
      projectId: ASSISTANT_SPACE_ID,
      title: 'Inbox triage',
      status: 'completed'
    })
    const run = thread({
      id: 'run-2',
      projectId: ASSISTANT_SPACE_ID,
      title: 'Run · 2 Jan',
      assistantTaskId: 'task-1',
      status: 'failed',
      updatedAt: 300
    })

    panel.hydrateFromThreads([task, run], [])

    expect(panel.assistantNotifications.map((n) => n.title)).toEqual(['Inbox triage hit an error'])
  })
})

describe('dropping a deleted thread', () => {
  it('retires the entries and tells the durable store', () => {
    panel.add(payload('a', { threadId: 'gone' }))
    panel.add(payload('b', { threadId: 'kept' }))

    panel.dismissForThread('project-1', 'gone')

    expect(panel.projectNotifications.map((n) => n.id)).toEqual(['b'])
    expect(invoke).toHaveBeenCalledWith('notification:dismissInboxForThread', 'project-1', 'gone')
  })
})

describe('duplicate delivery', () => {
  it('keeps one entry per id', () => {
    panel.add(payload('a'))
    panel.add(payload('a'))
    expect(panel.totalCount).toBe(1)
  })
})

describe('opening the thread', () => {
  it('retires a completed entry once the thread is read', () => {
    // The other half of the dismissal rule: reading the thread acknowledges the
    // moments it reports, so reconcileThread retires them.
    panel.add(payload('a', { kind: 'completed' }))
    panel.reconcileThread(thread({ status: 'completed', read: false }))
    expect(panel.totalCount).toBe(1)

    panel.reconcileThread(thread({ status: 'completed', read: true }))
    expect(panel.totalCount).toBe(0)
  })

  it('keeps a needs-attention entry while the thread is parked on the user', () => {
    // A parked thread is live state, so reading its card answers nothing; only
    // the status change that answers the card retires the entry.
    panel.add(payload('a', { kind: 'attention' }))
    panel.reconcileThread(thread({ status: 'awaiting_approval', read: true }))
    expect(panel.totalCount).toBe(1)

    panel.reconcileThread(thread({ status: 'executing', read: true }))
    expect(panel.totalCount).toBe(0)
  })

  it('leaves other threads alone', () => {
    panel.add(payload('a', { threadId: 'thread-1' }))
    panel.add(payload('b', { threadId: 'thread-2' }))
    panel.reconcileThread(thread({ id: 'thread-1', status: 'completed', read: true }))
    expect(panel.projectNotifications.map((n) => n.id)).toEqual(['b'])
  })
})

/**
 * A temporary (side) chat belongs to the entity that spawned it, and it wears
 * that side chat's own indicator colour everywhere: its parent project's tab
 * and rail, not the Chats tab and rail, and the side-chat blue, not the chat
 * teal. These cases pin that routing and that one colour down.
 */
describe('routing a temporary chat notification', () => {
  function temporaryChat(
    id: string,
    overrides: Partial<AgentNotificationPayload> = {}
  ): AgentNotificationPayload {
    return payload(id, {
      kind: 'chat-completed',
      source: 'temporary-chat',
      projectId: 'project-1',
      projectName: 'CodeInOven',
      temporaryChatId: 'temp-1',
      ...overrides
    })
  }

  it('groups a project side chat under the project, not the chats tab', () => {
    panel.add(temporaryChat('side'))
    expect(panel.projectNotifications.map((n) => n.id)).toEqual(['side'])
    expect(panel.chatNotifications).toEqual([])
    expect(panel.assistantNotifications).toEqual([])
  })

  it('groups an inbox side chat under chats and an assistant side chat under assistants', () => {
    panel.add(temporaryChat('inbox', { projectId: INBOX_PROJECT_ID }))
    panel.add(temporaryChat('assistant', { projectId: ASSISTANT_SPACE_ID }))
    expect(panel.chatNotifications.map((n) => n.id)).toEqual(['inbox'])
    expect(panel.assistantNotifications.map((n) => n.id)).toEqual(['assistant'])
    expect(panel.projectNotifications).toEqual([])
  })

  it('paints a side chat with the chat-completion tone its response earned', () => {
    panel.add(temporaryChat('side'))
    const entry = panel.projectNotifications[0]
    expect(entry && panel.accentColor(entry)).toBe('var(--color-chat-success)')
    expect(panel.hasTemporaryChat).toBe(true)
  })

  it('counts a project side chat on the project rail, never the chats rail', () => {
    panel.add(temporaryChat('side'))
    expect(panel.unreadRailSummary('chats')).toBeNull()
    expect(panel.unreadRailSummary('projects')).toEqual({
      count: 1,
      threadIds: ['thread-1'],
      label: '1 unread project',
      colors: ['var(--color-chat-success)']
    })
  })

  it('lists a settled turn and a side chat as two distinct rail accents', () => {
    panel.add(payload('turn'))
    panel.add(temporaryChat('side'))
    expect(panel.unreadRailSummary('projects')?.colors).toEqual([
      'var(--color-chat-success)',
      'var(--color-success)'
    ])
  })

  it('counts one unread thread however many notices it raised', () => {
    // One thread raises its own completion and a side chat's response: the row
    // is one unread thread, so the rail must not read two.
    panel.add(payload('turn'))
    panel.add(temporaryChat('side'))
    expect(panel.unreadRailSummary('projects')).toMatchObject({
      count: 1,
      threadIds: ['thread-1'],
      label: '1 unread project'
    })
  })

  it('reads a failed side chat as an error, not as a side-chat response', () => {
    panel.add(temporaryChat('failed', { kind: 'error' }))
    const entry = panel.projectNotifications[0]
    expect(entry && panel.accentColor(entry)).toBe('var(--color-danger)')
    expect(panel.hasTemporaryChat).toBe(false)
    expect(panel.hasError).toBe(true)
  })
})

/**
 * The view rail is the one indicator on screen on every page, so what it reports
 * has to come from the durable notices the bell holds, not only from the
 * renderer's bounded thread slice. These cases pin the family split and the
 * assistant rows the assistant store owns.
 */
describe('attention summary for the view rail', () => {
  it('reports the parked notices of its own family only', () => {
    panel.add(payload('project-gate', { kind: 'attention', projectId: 'project-1' }))
    panel.add(
      payload('chat-gate', { kind: 'attention', source: 'chat', projectId: INBOX_PROJECT_ID })
    )
    panel.add(
      payload('assistant-gate', {
        kind: 'attention',
        source: 'assistant',
        projectId: ASSISTANT_SPACE_ID
      })
    )
    expect(panel.attentionRailSummary('projects')).toEqual({
      count: 1,
      label: '1 project thread needs attention'
    })
    expect(panel.attentionRailSummary('chats')).toEqual({
      count: 1,
      label: '1 chat needs attention'
    })
    expect(panel.attentionRailSummary('assistant')).toEqual({
      count: 1,
      label: '1 assistant run needs attention'
    })
  })

  it('reports nothing for a quiet family', () => {
    panel.add(payload('done', { kind: 'completed' }))
    expect(panel.attentionRailSummary('projects')).toBeNull()
    expect(panel.attentionRailSummary('assistant')).toBeNull()
  })

  it('counts a missed scheduled fire and a parked unattended run as assistant attention', () => {
    assistantStore.missedRuns = [{ threadId: 'missed-1', assistantId: 'a1', dueAt: 10 }]
    assistantStore.recentBackgroundRuns = [
      { runThreadId: 'run-1', taskId: 'task-1', assistantId: 'a1', outcome: 'parked' }
    ]
    expect(panel.attentionRailSummary('assistant')).toEqual({
      count: 2,
      label: '2 assistant runs need attention'
    })
    expect(panel.attentionRailSummary('projects')).toBeNull()
  })

  it('reports a parked browser chat on the browser rail, not the project rail', () => {
    panel.add(
      payload('browser-gate', {
        kind: 'attention',
        source: 'browser',
        projectId: GLOBAL_BROWSER_PROJECT_ID
      })
    )
    expect(panel.attentionRailSummary('projects')).toBeNull()
    expect(panel.attentionRailSummary('browser')).toEqual({
      count: 1,
      label: '1 browser chat needs attention'
    })
  })

  it('never counts the same parked run twice: its own notice already stands for it', () => {
    assistantStore.recentBackgroundRuns = [
      { runThreadId: 'run-1', taskId: 'task-1', assistantId: 'a1', outcome: 'parked' }
    ]
    panel.add(
      payload('run-gate', {
        kind: 'attention',
        source: 'assistant',
        projectId: ASSISTANT_SPACE_ID,
        threadId: 'run-1'
      })
    )
    expect(panel.attentionRailSummary('assistant')?.count).toBe(1)
  })
})
