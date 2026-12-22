import { describe, expect, it } from 'vitest'
import { ChatEnginePermissions } from '../../../src/main/chat/chat-engine/chat-engine-permissions'
import type { PendingPermissionInfo } from '../../../src/main/chat/chat-engine/chat-engine-types'
import type { PermissionRequest } from '../../../src/lib/types'

/**
 * OpenCode V2 reports a shell permission request with the action `shell` and
 * carries the command in the permission resources (`patterns`), not in
 * metadata. The app policy has to read those command resources: otherwise a
 * destructive command looks like an ordinary path, and a workspace command
 * cannot be proven confined.
 */

const WORKSPACE = '/Users/me/.config/pillardash/codeinoven/chats-cwd/thread-1'

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'permission-1',
    sessionId: 'session-1',
    permission: 'shell',
    patterns: ['rm -rf "$HOME/.cache"'],
    metadata: { type: 'tool', messageID: 'msg-1', id: 'call-1' },
    ...overrides
  }
}

interface Harness {
  unit: ChatEnginePermissions
  driver: { id: string; replyPermission: (...args: never[]) => Promise<void> }
  replies: Array<{ reply: string; message?: string }>
  pendingPermissions: Map<string, PendingPermissionInfo>
}

function harness(): Harness {
  const pendingPermissions = new Map<string, PendingPermissionInfo>()
  const replies: Array<{ reply: string; message?: string }> = []
  const host = {
    state: {
      pendingPermissions,
      chatAttachmentAllowlists: new Map(),
      agentCreatedFiles: new Map(),
      childSessionOwners: new Map(),
      ovenChat: { remote: () => false }
    },
    storage: {
      appendRaw: async () => undefined,
      getConfig: async () => ({}),
      resolve: (path: string) => (path.includes('chats-cwd') ? WORKSPACE : path)
    },
    sessionRegistry: new Map([
      [
        'session-1',
        {
          sessionId: 'session-1',
          projectId: 'inbox',
          threadId: 'thread-1',
          projectPath: WORKSPACE,
          permissionLevel: 'auto_review',
          driverId: 'opencode'
        }
      ]
    ]),
    units: {
      turns: {
        markProjectActive: () => undefined,
        markHarnessActive: () => undefined,
        isUserActive: () => false
      },
      'temporary-chats': { temporaryChatForSession: () => undefined },
      'runtime-workflows': {
        collectChatAttachmentPaths: async () => [],
        achievementOwnsDecisions: async () => false
      }
    },
    threadManager: {
      getThread: async () => ({
        id: 'thread-1',
        settings: { fileSystemMode: false }
      }),
      setStatus: async () => undefined
    },
    broadcast: () => undefined
  }
  const unit = new ChatEnginePermissions(host as never)
  const driver = {
    id: 'opencode',
    replyPermission: async (
      _projectPath: string,
      _requestId: string,
      reply: string,
      message?: string
    ) => {
      replies.push({ reply, ...(message === undefined ? {} : { message }) })
    }
  }
  return { unit, driver, replies, pendingPermissions }
}

describe('OpenCode shell permission resources', () => {
  it('reads the command from patterns and cards an outside destructive delete', async () => {
    const test = harness()

    await test.unit.handlePermissionAsked(
      'opencode',
      { type: 'permission.asked', sessionId: 'session-1', permission: request() },
      test.driver as never
    )

    expect(test.replies).toHaveLength(0)
    const pending = test.pendingPermissions.get('permission-1')
    expect(pending).toBeDefined()
    expect(pending?.policy.decision).toBe('ask')
    expect(pending?.policy.reason).toContain('Recursive or destructive command')
  })

  it('proves a listing command inside the chat workspace without a card', async () => {
    const test = harness()

    await test.unit.handlePermissionAsked(
      'opencode',
      {
        type: 'permission.asked',
        sessionId: 'session-1',
        permission: request({ patterns: ['ls -la'] })
      },
      test.driver as never
    )

    expect(test.replies).toEqual([{ reply: 'once' }])
    expect(test.pendingPermissions.size).toBe(0)
  })
})
