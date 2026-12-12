import { describe, expect, it } from 'vitest'
import { AcpPermissionRegistry } from '../../../src/main/drivers/acp/acp-permissions'
import type { AcpRequestPermissionParams } from '../../../src/main/drivers/acp/acp-protocol'

/**
 * Who a pending ACP permission belongs to when it is cancelled.
 *
 * An agent may ask on a session it created for a delegated agent, which this app
 * never bound. The card is raised on the thread whose turn is running, so the
 * request has to remember both ids: the agent's own for the reply, and the
 * owning one for `session/cancel`, which names the session the turn runs on. A
 * registry that only remembered the first would leave the agent waiting on a
 * decision nothing will ever settle.
 */

function params(sessionId: string): AcpRequestPermissionParams {
  return {
    sessionId,
    toolCall: { toolCallId: 'call_1', title: 'Run the tests', kind: 'execute' },
    options: [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
    ]
  } as AcpRequestPermissionParams
}

const ROOT = 'acp-root'
const CHILD = 'acp-child'

describe('ACP permission ownership', () => {
  it('cancels a child session’s card when the turn it belongs to is cancelled', async () => {
    const permissions = new AcpPermissionRegistry('acp')
    const { requestId, decision } = permissions.open(params(CHILD), ROOT)

    permissions.cancelSession(ROOT)

    // The agent must be told, or it waits on a promise no reply will ever settle.
    await expect(decision).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(permissions.has(requestId)).toBe(false)
  })

  it('leaves the card alone when a different session is cancelled', () => {
    const permissions = new AcpPermissionRegistry('acp')
    const { requestId } = permissions.open(params(CHILD), ROOT)

    permissions.cancelSession('acp-other')

    expect(permissions.has(requestId)).toBe(true)
  })

  it('answers a request raised on the thread’s own session the same way', () => {
    const permissions = new AcpPermissionRegistry('acp')
    const { requestId } = permissions.open(params(ROOT))

    expect(permissions.reply(requestId, 'once')).toMatchObject({
      outcome: { outcome: 'selected', optionId: 'allow_once' }
    })
    expect(permissions.has(requestId)).toBe(false)
  })
})
