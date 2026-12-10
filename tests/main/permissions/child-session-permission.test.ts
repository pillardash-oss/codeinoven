import { describe, expect, it } from 'vitest'
import { ChatEnginePermissions } from '../../../src/main/chat/chat-engine/chat-engine-permissions'
import type {
  ChildSessionInfo,
  PendingPermissionInfo
} from '../../../src/main/chat/chat-engine/chat-engine-types'
import type { PermissionRequest } from '../../../src/lib/types'

/**
 * A permission a harness asks on a session of its own.
 *
 * opencode runs a delegated agent in a child session it created, and that child
 * asks the app for tools under its own session id. The engine only registers the
 * thread's session, so the request used to be logged and dropped: no card, no
 * reply, and the child blocked for the rest of the turn. The card belongs on the
 * thread that can answer it, while the reply must still be addressed with the
 * child's own id, because a driver that routes by session would otherwise answer
 * to the wrong one.
 */

const PROJECT_PATH = '/Users/me/codeinoven'
const CHILD = 'ses_child'

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'permission-child',
    sessionId: CHILD,
    permission: 'shell',
    // A destructive shell call: auto review asks about this one instead of
    // answering it, which is what puts a card in front of the user.
    patterns: ['rm -rf node_modules'],
    metadata: { command: 'rm -rf node_modules' },
    ...overrides
  }
}

interface RoutingHarness {
  unit: ChatEnginePermissions
  driver: { id: string; replyPermission: (...args: never[]) => Promise<void> }
  replies: Array<{ requestId: string; sessionId?: string }>
  pendingPermissions: Map<string, PendingPermissionInfo>
}

function harness(childOwner: ChildSessionInfo | undefined): RoutingHarness {
  const pendingPermissions = new Map<string, PendingPermissionInfo>()
  const replies: Array<{ requestId: string; sessionId?: string }> = []
  const host = {
    state: {
      pendingPermissions,
      chatAttachmentAllowlists: new Map(),
      agentCreatedFiles: new Map(),
      childSessionOwners: new Map(childOwner === undefined ? [] : [[CHILD, childOwner]])
    },
    storage: {
      appendRaw: async () => undefined,
      getConfig: async () => ({}),
      // The scope's workspace directory is the project's own path in this fake.
      resolve: (path: string) => path
    },
    sessionRegistry: new Map([
      [
        'thread-session',
        {
          sessionId: 'thread-session',
          projectId: 'project-1',
          threadId: 'thread-1',
          projectPath: PROJECT_PATH,
          permissionLevel: 'auto_review',
          driverId: 'opencode'
        }
      ]
    ]),
    units: {
      turns: {
        markProjectActive: () => undefined,
        markHarnessActive: () => undefined,
        // Nobody is typing, so the card's own deadline is the only clock.
        isUserActive: () => false
      },
      'temporary-chats': { temporaryChatForSession: () => undefined },
      'runtime-workflows': {
        collectChatAttachmentPaths: async () => [],
        // Nothing here is an achievement run: every card waits for a person.
        achievementOwnsDecisions: async () => false
      }
    },
    threadManager: { getThread: async () => null, setStatus: async () => undefined },
    broadcast: () => undefined
  }
  const unit = new ChatEnginePermissions(host as never)
  const driver = {
    id: 'opencode',
    replyPermission: async (
      _projectPath: string,
      requestId: string,
      _reply: string,
      _message?: string,
      sessionId?: string
    ) => {
      replies.push({ requestId, ...(sessionId === undefined ? {} : { sessionId }) })
    }
  }
  return { unit, driver, replies, pendingPermissions }
}

const CHILD_OWNER: ChildSessionInfo = {
  projectId: 'project-1',
  threadId: 'thread-1',
  projectPath: PROJECT_PATH,
  driverId: 'opencode',
  parentSessionId: 'thread-session'
}

describe('a permission asked on a child session', () => {
  it('raises its card on the thread that owns the child', async () => {
    const test = harness(CHILD_OWNER)

    await test.unit.handlePermissionAsked(
      'opencode',
      { type: 'permission.asked', sessionId: CHILD, permission: request() },
      test.driver as never
    )

    const pending = test.pendingPermissions.get('permission-child')
    expect(pending).toBeDefined()
    // The card belongs to the thread a person can answer it from...
    expect(pending?.session.threadId).toBe('thread-1')
    expect(pending?.session.sessionId).toBe('thread-session')
    // ...while the request keeps the id the driver asked with.
    expect(pending?.request.sessionId).toBe(CHILD)
  })

  it('answers with the child session id, not the thread’s', async () => {
    const test = harness(CHILD_OWNER)
    await test.unit.handlePermissionAsked(
      'opencode',
      { type: 'permission.asked', sessionId: CHILD, permission: request() },
      test.driver as never
    )
    const pending = test.pendingPermissions.get('permission-child')
    if (!pending) throw new Error('the card was not raised')

    await test.unit.replyPermissionRaw(pending, 'once', 'user')

    // A driver that routes the reply by session id (opencode posts to
    // /api/session/<id>/permission/<request>/reply) must receive the child's.
    expect(test.replies).toEqual([{ requestId: 'permission-child', sessionId: CHILD }])
    expect(test.pendingPermissions.size).toBe(0)
  })

  it('still refuses a request whose child this app never heard of', async () => {
    const test = harness(undefined)

    await test.unit.handlePermissionAsked(
      'opencode',
      { type: 'permission.asked', sessionId: CHILD, permission: request() },
      test.driver as never
    )

    expect(test.pendingPermissions.size).toBe(0)
    expect(test.replies).toHaveLength(0)
  })
})
