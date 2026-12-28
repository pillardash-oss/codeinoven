import { describe, expect, it } from 'vitest'

import {
  userRequestTextForVisualGuard,
  visualDeliverableRequest
} from '../../src/main/chat/visual-deliverable-guard'
import type { AgentMessage, PromptReference } from '../../src/lib/types'

/**
 * The fixed paragraph every reference message carries before its excerpts. Its
 * wording names both "a design open in the app browser" and "an HTML or SVG
 * artifact you rendered", which once made the guard read a plain question about
 * email DNS as a request to draw an SVG.
 */
const REFERENCE_PROMPT_PREAMBLE =
  'The user quoted excerpts from your earlier response as references, may have picked elements from a design open in the app browser, from any other page that browser is showing, or from an HTML or SVG artifact you rendered in this conversation, may have annotated passages of a project document in the file panel, may have noted moments on a video composition timeline in the video board, and may have drawn numbered marks on a picture you rendered in the conversation. References without a comment are context the user wants accounted for. Combine all references and the typed message into one work list and cover every item.'

function userMessage(text: string, references?: PromptReference[]): AgentMessage {
  return {
    id: 'user-1',
    role: 'user',
    parts: [
      {
        type: 'text',
        id: 'user-1-text',
        messageID: 'user-1',
        text
      }
    ],
    ...(references ? { references } : {}),
    createdAt: 1
  }
}

describe('visual deliverable guard request text', () => {
  it('ignores the reference prompt boilerplate and quoted selection', () => {
    const reference: PromptReference = {
      id: 'ref-1',
      label: 'Selection 1',
      text: 'The skill recommends sending cold outreach from a secondary domain, not the primary domain. We are set up on hey@osaitech.dev. For six emails that is low risk, but say if you want a secondary domain before volume grows.',
      comment:
        "hey@osaitech.dev is the reply-to. but the from email is out.osaitech.dev. Does this hurt the domain's reputation?"
    }
    const mirrorMessage = userMessage('', [reference])
    const transportText = [
      REFERENCE_PROMPT_PREAMBLE,
      `[Selection 1]\nUser comment: ${reference.comment}\n<selection>\n${reference.text}\n</selection>`,
      'User message:\n'
    ].join('\n\n')

    // The old input (the harness transport text) matched on "design" in the
    // preamble followed by "SVG" a few words later.
    expect(visualDeliverableRequest(transportText)).toEqual({ noun: 'svg' })
    expect(visualDeliverableRequest(userRequestTextForVisualGuard(mirrorMessage))).toBeNull()
  })

  it('still catches a real visual request in the typed message', () => {
    expect(
      visualDeliverableRequest(
        userRequestTextForVisualGuard(userMessage('Design a logo for my brand'))
      )
    ).toEqual({ noun: 'logo' })
  })

  it('counts a visual request written in a reference comment', () => {
    const reference: PromptReference = {
      id: 'ref-1',
      label: 'Selection 1',
      text: 'The setup currently uses one mailbox.',
      comment: 'Create an SVG diagram of this setup for me'
    }
    expect(
      visualDeliverableRequest(userRequestTextForVisualGuard(userMessage('', [reference])))
    ).toEqual({ noun: 'svg' })
  })

  it('does not treat a quoted selection as the user request', () => {
    const reference: PromptReference = {
      id: 'ref-1',
      label: 'Selection 1',
      text: 'Here is how you design a logo for a new brand.',
      comment: 'Is this the right order of steps?'
    }
    expect(
      visualDeliverableRequest(userRequestTextForVisualGuard(userMessage('', [reference])))
    ).toBeNull()
  })
})
