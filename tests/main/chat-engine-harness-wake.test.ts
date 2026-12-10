import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../src/lib/types'
import { isHarnessInitiatedTurn } from '../../src/main/chat/chat-engine/chat-engine-harness-wake'

const SESSION = 'ses_woken'

function statusEvent(state: 'working' | 'idle' | 'error'): AgentEvent {
  if (state === 'working') {
    return { type: 'session.status', sessionId: SESSION, status: { state: 'working' } }
  }
  return { type: 'session.status', sessionId: SESSION, status: { state: 'idle' } }
}

describe('a harness starting a turn on its own', () => {
  it('starts the turn when a settled session reports it is working', () => {
    expect(
      isHarnessInitiatedTurn({
        event: statusEvent('working'),
        currentStatus: { state: 'idle' },
        ephemeral: false,
        stoppedByUser: false
      })
    ).toBe(true)
  })

  it('leaves a live turn alone: a repeated working status is not a new turn', () => {
    expect(
      isHarnessInitiatedTurn({
        event: statusEvent('working'),
        currentStatus: { state: 'working' },
        ephemeral: false,
        stoppedByUser: false
      })
    ).toBe(false)
  })

  it('never revives a session the user stopped', () => {
    expect(
      isHarnessInitiatedTurn({
        event: statusEvent('working'),
        currentStatus: { state: 'idle' },
        ephemeral: false,
        stoppedByUser: true
      })
    ).toBe(false)
  })

  it('ignores disposable utility sessions', () => {
    expect(
      isHarnessInitiatedTurn({
        event: statusEvent('working'),
        currentStatus: undefined,
        ephemeral: true,
        stoppedByUser: false
      })
    ).toBe(false)
  })

  it('ignores every event that is not a status turning working', () => {
    for (const event of [
      statusEvent('idle'),
      statusEvent('error'),
      { type: 'session.idle', sessionId: SESSION } as AgentEvent,
      { type: 'session.error', sessionId: SESSION, error: 'boom' } as AgentEvent
    ]) {
      expect(
        isHarnessInitiatedTurn({
          event,
          currentStatus: undefined,
          ephemeral: false,
          stoppedByUser: false
        })
      ).toBe(false)
    }
  })

  it('starts a turn for a session the app has no status for yet', () => {
    expect(
      isHarnessInitiatedTurn({
        event: statusEvent('working'),
        currentStatus: undefined,
        ephemeral: false,
        stoppedByUser: false
      })
    ).toBe(true)
  })
})
