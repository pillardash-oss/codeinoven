import { describe, expect, it } from 'vitest'
import type { AgentPart } from '../../../src/lib/types'
import {
  changeReadHasOlder,
  changeReadMount,
  changeReadShrank,
  foldFeedsLiveTurn,
  groupTraceIntoChains,
  latestWorkingTraceParts,
  mergeTurnSubagents,
  mergeTurnTraceParts,
  mountedTracePartCount,
  mountedTraceStepCount,
  shouldMountWorkingTrace,
  traceMayHaveOlderSteps,
  type SubagentPart
} from '../../../src/renderer/lib/working-trace-parts'

function toolPart(id: string, status: 'pending' | 'running' | 'completed'): AgentPart {
  return {
    id,
    messageID: `message-${status}`,
    type: 'tool',
    callID: id.replace('claude-tool-', ''),
    tool: 'Read',
    state: { status, input: {} }
  }
}

describe('latestWorkingTraceParts', () => {
  it('collapses repeated Claude tool lifecycle IDs to their latest state', () => {
    const duplicateId = 'claude-tool-toolu_01PFSDDYvveNbbqpHaTWewav'
    const first = toolPart(duplicateId, 'running')
    const unrelated = toolPart('claude-tool-other', 'running')
    const latest = toolPart(duplicateId, 'completed')

    expect(latestWorkingTraceParts([first, unrelated, latest])).toEqual([latest, unrelated])
  })

  it('preserves distinct lifecycle parts in their original order', () => {
    const first = toolPart('claude-tool-first', 'running')
    const second = toolPart('claude-tool-second', 'pending')

    expect(latestWorkingTraceParts([first, second])).toEqual([first, second])
  })

  it('never renders a step marker, reason or not', () => {
    // Regression: `step-finish` is bookkeeping carrying a step's tokens and
    // cost, and drawing it printed the harness's own reason as a trace row
    // (`Step complete · tool-calls`).
    const stepStart: AgentPart = {
      id: 'step-start',
      messageID: 'message-1',
      type: 'step-start'
    }
    const stepFinish: AgentPart = {
      id: 'step-finish',
      messageID: 'message-1',
      type: 'step-finish',
      reason: 'tool-calls',
      tokens: {
        input: 10,
        output: 20,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 30
      }
    }
    const work = toolPart('claude-tool-first', 'completed')

    expect(latestWorkingTraceParts([stepStart, work, stepFinish])).toEqual([work])
  })
})

describe('groupTraceIntoChains', () => {
  function textPart(id: string, text: string): AgentPart {
    return { id, messageID: 'message-1', type: 'text', text }
  }

  it('drops an output-only chain that repeats the chain above it', () => {
    // Regression: a re-emitted Claude record put the same paragraph at index 0
    // and index 1, so the trace drew it twice under one set of steps.
    const prose = 'Writing a scratch reproduction against the checkpoint manager.'
    const chains = groupTraceIntoChains([
      toolPart('claude-tool-first', 'completed'),
      textPart('claude-text-1', prose),
      textPart('claude-text-0', prose),
      toolPart('claude-tool-second', 'completed')
    ])

    expect(chains.map((chain) => chain.output?.text ?? null)).toEqual([prose, null])
    expect(chains[0]?.steps).toHaveLength(1)
    expect(chains[1]?.steps).toHaveLength(1)
  })

  it('keeps an identical paragraph that follows its own work', () => {
    const prose = 'Same words, said again after new work.'
    const chains = groupTraceIntoChains([
      toolPart('claude-tool-first', 'completed'),
      textPart('claude-text-0', prose),
      toolPart('claude-tool-second', 'completed'),
      textPart('claude-text-1', prose)
    ])

    expect(chains).toHaveLength(2)
    expect(chains[1]?.steps).toHaveLength(1)
  })

  it('keeps a chain identity when its output arrives, so the live chain is not remounted', () => {
    // Regression: a chain was keyed by the text that closed it, so it was
    // destroyed and re-created the moment the agent spoke. Everything the
    // reader had opened inside it   a reasoning block, a tool card, the chain
    // itself   was thrown away while the work they were reading kept arriving.
    const before = groupTraceIntoChains([
      toolPart('claude-tool-first', 'running'),
      toolPart('claude-tool-second', 'running')
    ])
    const after = groupTraceIntoChains([
      toolPart('claude-tool-first', 'completed'),
      toolPart('claude-tool-second', 'completed'),
      textPart('claude-text-1', 'Here is what I found.')
    ])

    expect(before).toHaveLength(1)
    expect(after).toHaveLength(1)
    expect(after[0]?.output).not.toBeNull()
    expect(after[0]?.id).toBe(before[0]?.id)
  })

  it('keys a chain with no steps by its own text', () => {
    const chains = groupTraceIntoChains([
      textPart('claude-text-0', 'First paragraph.'),
      textPart('claude-text-1', 'Second paragraph.')
    ])

    expect(chains.map((chain) => chain.id)).toEqual(['claude-text-0', 'claude-text-1'])
  })
})

describe('shouldMountWorkingTrace', () => {
  it('mounts a live turn even before its first part has streamed in', () => {
    // Regression: a busy thread with zero parts must still show the trace
    // shell (spinner + header), not collapse to a bare "Working..." line.
    expect(shouldMountWorkingTrace(0, true)).toBe(true)
  })

  it('keeps a finished turn with no parts collapsed', () => {
    expect(shouldMountWorkingTrace(0, false)).toBe(false)
  })

  it('keeps a restored turn with parts mounted even once no longer live', () => {
    expect(shouldMountWorkingTrace(3, false)).toBe(true)
  })

  it('keeps a live turn with parts mounted', () => {
    expect(shouldMountWorkingTrace(2, true)).toBe(true)
  })
})

describe('changeReadMount', () => {
  it('mounts a poll delta onto a fold that already holds its page', () => {
    expect(changeReadMount({ foldPartCount: 15, windowLoaded: true })).toBe('merge')
  })

  it('reloads the newest page into a fold that holds nothing', () => {
    // Regression: a change read is `what the log touched since the cursor`,
    // so merging one into an empty fold mounted the three entries that moved as
    // if they were the whole trace, while the header kept stating the full
    // read's totals.
    expect(changeReadMount({ foldPartCount: 0, windowLoaded: false })).toBe('reload')
  })

  it('reloads a fold grown only by live events, with no window behind it', () => {
    // Regression: live part events filled the cache with the five parts that
    // streamed after a return, and the poll merged its delta onto those rows
    // forever because the fold was not empty.
    expect(changeReadMount({ foldPartCount: 5, windowLoaded: false })).toBe('reload')
  })
})

describe('changeReadHasOlder', () => {
  it('re-enables paging when the fold holds fewer trace parts than the turn', () => {
    // Regression: a change read carried the total (52) but not `hasOlder`, so
    // a five-row fold with a 52-step header never asked for older pages.
    const parts = [
      toolPart('part-1', 'completed'),
      toolPart('part-2', 'completed'),
      toolPart('part-3', 'completed'),
      toolPart('part-4', 'completed'),
      toolPart('part-5', 'completed')
    ]
    expect(changeReadHasOlder({ total: 52, parts })).toBe(true)
  })

  it('reports no older work once the fold holds every trace part', () => {
    const parts = [toolPart('part-1', 'completed'), toolPart('part-2', 'completed')]
    expect(changeReadHasOlder({ total: 2, parts })).toBe(false)
  })

  it('ignores task-list parts checked in beside the trace', () => {
    const todo: AgentPart = {
      id: 'todo-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'todo-1',
      tool: 'todowrite',
      state: { status: 'completed', input: {} }
    }
    const parts = [toolPart('part-1', 'completed'), todo]
    expect(mountedTracePartCount(parts)).toBe(1)
    expect(changeReadHasOlder({ total: 2, parts })).toBe(true)
  })
})

describe('changeReadShrank', () => {
  it('does not treat a live-appended task-list part as entries the log dropped', () => {
    // Regression: a 164-step fold that had fully loaded looked larger than the
    // change read's total because a task-list part appended from the live event
    // stream was counted. Every poll remounted the newest 15 rows, so the trace
    // collapsed back to a handful of steps instead of staying scrollable.
    const todo: AgentPart = {
      id: 'todo-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'todo-1',
      tool: 'cio_todo_write',
      state: { status: 'completed', input: {} }
    }
    const parts = [
      toolPart('part-1', 'completed'),
      toolPart('part-2', 'completed'),
      toolPart('part-3', 'completed'),
      todo
    ]
    expect(changeReadShrank({ total: 3, parts })).toBe(false)
  })

  it('reports a fold that truly holds entries the log dropped', () => {
    const parts = [toolPart('part-1', 'completed'), toolPart('part-2', 'completed')]
    expect(changeReadShrank({ total: 1, parts })).toBe(true)
  })
})

describe('traceMayHaveOlderSteps', () => {
  it('allows paging while the header states more steps than are mounted', () => {
    // Regression: a live trace whose `hasOlder` flag stayed false still showed
    // a 164-step total above a 15-step page, and every scroll request was
    // rejected by the store. The step total is a second witness that older
    // work exists.
    expect(
      traceMayHaveOlderSteps({
        hasOlder: false,
        totalSteps: 164,
        parts: [toolPart('part-1', 'completed')]
      })
    ).toBe(true)
  })

  it('stops once every step is mounted', () => {
    expect(
      traceMayHaveOlderSteps({
        hasOlder: false,
        totalSteps: 2,
        parts: [toolPart('part-1', 'completed'), toolPart('part-2', 'completed')]
      })
    ).toBe(false)
  })

  it('does not count prose or task-list entries as missing steps', () => {
    const text: AgentPart = { id: 'text-1', messageID: 'm', type: 'text', text: 'done' }
    const todo: AgentPart = {
      id: 'todo-1',
      messageID: 'm',
      type: 'tool',
      callID: 'todo-1',
      tool: 'cio_todo_write',
      state: { status: 'completed', input: {} }
    }
    expect(mountedTraceStepCount([toolPart('part-1', 'completed'), text, todo])).toBe(1)
    expect(
      traceMayHaveOlderSteps({
        hasOlder: false,
        totalSteps: 1,
        parts: [toolPart('part-1', 'completed'), text, todo]
      })
    ).toBe(false)
  })
})

describe('foldFeedsLiveTurn', () => {
  /** The prompt that opened the turn, so a fold at or after it is this turn's. */
  const promptCreatedAt = 1_700_000_000_000

  it('draws the durable fold of a turn whose work is still unmirrored', () => {
    // Regression: a delivered prompt with no assistant row yet used to drop the
    // durable fold outright, so the trace drew whatever few rows the stale
    // mirror held   three rows under a header stating ninety-two steps. The
    // header totals ride beside every fold page (`totalSteps`, `turnSpan`,
    // `turnCompacted`), so a body built without the fold can never match them.
    expect(
      foldFeedsLiveTurn({
        pendingLiveTurn: true,
        foldBelongsToTurn: true,
        foldBoundaryTs: promptCreatedAt,
        promptCreatedAt
      })
    ).toBe(true)
  })

  it('draws the fold of a turn that already has an assistant row', () => {
    expect(
      foldFeedsLiveTurn({
        pendingLiveTurn: false,
        foldBelongsToTurn: true,
        foldBoundaryTs: promptCreatedAt,
        promptCreatedAt
      })
    ).toBe(true)
  })

  it('holds the fold back while it still belongs to the turn before the prompt', () => {
    expect(
      foldFeedsLiveTurn({
        pendingLiveTurn: true,
        foldBelongsToTurn: true,
        foldBoundaryTs: promptCreatedAt - 60_000,
        promptCreatedAt
      })
    ).toBe(false)
  })

  it('holds the fold back while no read has stated a boundary', () => {
    expect(
      foldFeedsLiveTurn({
        pendingLiveTurn: true,
        foldBelongsToTurn: true,
        foldBoundaryTs: null,
        promptCreatedAt
      })
    ).toBe(false)
  })

  it('never draws a fold scoped to an earlier turn, pending or not', () => {
    expect(
      foldFeedsLiveTurn({
        pendingLiveTurn: false,
        foldBelongsToTurn: false,
        foldBoundaryTs: promptCreatedAt + 1,
        promptCreatedAt
      })
    ).toBe(false)
  })
})

describe('mergeTurnSubagents', () => {
  function subagent(id: string, status: 'pending' | 'running' | 'completed'): SubagentPart {
    return {
      type: 'subagent',
      id,
      messageID: `message-${id}`,
      activity: {
        status,
        agent: 'implementation',
        description: `task ${id}`,
        background: false
      }
    }
  }

  it('reports a delegated worker the mounted page never held', () => {
    // Regression: the header read sub-agents from the mounted window, so a long
    // turn whose delegation sat on an older page showed no sub-agent at all.
    const merged = mergeTurnSubagents([subagent('worker', 'running')], [])
    expect(merged.map((part) => part.id)).toEqual(['worker'])
  })

  it('keeps the fold order and appends workers only the stream has shown', () => {
    const merged = mergeTurnSubagents(
      [subagent('first', 'running'), subagent('second', 'running')],
      [subagent('third', 'pending')]
    )
    expect(merged.map((part) => part.id)).toEqual(['first', 'second', 'third'])
  })

  it('takes the mounted snapshot when the live stream has advanced it', () => {
    const merged = mergeTurnSubagents(
      [subagent('worker', 'running')],
      [subagent('worker', 'completed')]
    )
    expect(merged.map((part) => part.activity.status)).toEqual(['completed'])
  })

  it('never takes a stale running snapshot back over a settled worker', () => {
    const merged = mergeTurnSubagents(
      [subagent('worker', 'completed')],
      [subagent('worker', 'running')]
    )
    expect(merged.map((part) => part.activity.status)).toEqual(['completed'])
  })
})

describe('traceMayHaveOlderSteps', () => {
  it('allows paging while the header states more steps than are mounted', () => {
    // Regression: a live trace whose `hasOlder` flag stayed false still showed
    // a large total above a small page, and every scroll request was rejected.
    // The step total is a second witness that older work exists.
    expect(
      traceMayHaveOlderSteps({
        hasOlder: false,
        totalSteps: 164,
        parts: [toolPart('part-1', 'completed')]
      })
    ).toBe(true)
  })

  it('stops once every step is mounted', () => {
    expect(
      traceMayHaveOlderSteps({
        hasOlder: false,
        totalSteps: 2,
        parts: [toolPart('part-1', 'completed'), toolPart('part-2', 'completed')]
      })
    ).toBe(false)
  })

  it('does not count prose or task-list entries as missing steps', () => {
    const text: AgentPart = { id: 'text-1', messageID: 'm', type: 'text', text: 'done' }
    const todo: AgentPart = {
      id: 'todo-1',
      messageID: 'm',
      type: 'tool',
      callID: 'todo-1',
      tool: 'cio_todo_write',
      state: { status: 'completed', input: {} }
    }
    expect(mountedTraceStepCount([toolPart('part-1', 'completed'), text, todo])).toBe(1)
    expect(
      traceMayHaveOlderSteps({
        hasOlder: false,
        totalSteps: 1,
        parts: [toolPart('part-1', 'completed'), text, todo]
      })
    ).toBe(false)
  })
})

describe('mergeTurnTraceParts', () => {
  it('keeps a long mirrored turn chronological when the durable fold only has its newest page', () => {
    // Regression: a foreign window mirrored the whole run while the durable
    // fold held only its newest page; prepending that suffix put the newest
    // steps above the older ones that followed them.
    const mirrored = [
      toolPart('part-1', 'completed'),
      toolPart('part-2', 'completed'),
      toolPart('part-3', 'completed')
    ]
    const durableSuffix = [toolPart('part-3', 'completed'), toolPart('part-4', 'completed')]
    const merged = mergeTurnTraceParts([], durableSuffix, mirrored)
    expect(merged.map((part) => part.id)).toEqual(['part-1', 'part-2', 'part-3', 'part-4'])
  })

  it('uses a longer durable page when the mirror holds only recent steps', () => {
    const durable = [
      toolPart('part-1', 'completed'),
      toolPart('part-2', 'completed'),
      toolPart('part-3', 'completed')
    ]
    const mirrored = [toolPart('part-3', 'completed')]
    const merged = mergeTurnTraceParts([], durable, mirrored)
    expect(merged.map((part) => part.id)).toEqual(['part-1', 'part-2', 'part-3'])
  })
})
