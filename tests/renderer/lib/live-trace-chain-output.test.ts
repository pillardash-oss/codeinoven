import { describe, expect, it } from 'vitest'
import type { AgentPart } from '../../../src/lib/types'
import {
  groupTraceIntoChains,
  traceChainShowsOutput
} from '../../../src/renderer/lib/working-trace-parts'

function reasoning(id: string): AgentPart {
  return { id, messageID: 'trace', type: 'reasoning', text: 'thinking' }
}

function text(id: string, body: string): AgentPart {
  return { id, messageID: 'trace', type: 'text', text: body }
}

/** The shape of a long live turn: work, a long report on that work, then more work. */
function liveTurnParts(): AgentPart[] {
  return [
    reasoning('r1'),
    text('report', 'I traced the whole path. Here is what I found.'),
    reasoning('r2')
  ]
}

describe('traceChainShowsOutput', () => {
  it('draws the prose between tool calls while the turn is still working', () => {
    const [reportChain] = groupTraceIntoChains(liveTurnParts())

    expect(reportChain?.output?.id).toBe('report')
    expect(traceChainShowsOutput({ chain: reportChain! })).toBe(true)
  })

  it('keeps drawing the prose once the turn has handed over', () => {
    const [reportChain] = groupTraceIntoChains(liveTurnParts())

    expect(reportChain?.output?.id).toBe('report')
    expect(traceChainShowsOutput({ chain: reportChain! })).toBe(true)
  })

  it('has nothing to draw for a chain that wrote no text', () => {
    const chains = groupTraceIntoChains([reasoning('only')])

    expect(traceChainShowsOutput({ chain: chains[0]! })).toBe(false)
  })
})
