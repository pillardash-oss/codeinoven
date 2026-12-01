/******************************************************************************
 *                                                                           *
 *   STOP.  THIS GUARD IS NOT NEGOTIABLE AND NOT EDITABLE TO GET GREEN.      *
 *                                                                           *
 *   It enforces the ownership rule exactly as the user stated it:           *
 *                                                                           *
 *     "When creating these types of agents, they are not to commit, you     *
 *      are the one to validate and commit their work. But don't get it      *
 *      twisted, you are to commit your work every time you make a change,   *
 *      unless otherwise asked not to."                                      *
 *                                                                           *
 *   So a sub-agent, worker or pawn reports its changed paths as             *
 *   uncommitted and never commits, and the agent that spawned it validates   *
 *   and commits that work. The primary agent commits its own work every     *
 *   time it changes something, with a hash read back from git log.          *
 *                                                                           *
 *   The user also fixed WHERE that rule lives: the individual tools that     *
 *   create a delegated agent carry it (spawn_agent, pawn, create_           *
 *   assignment), and the general behavior prompt never does. The behavior   *
 *   prompt only talks about committing and validating the agent's own work.  *
 *                                                                           *
 *   The user also fixed HOW that commit is made: never with a broad stage.
 *   Every place the spawning agent is told to commit delegated work says to
 *   stage only the paths the worker reported, by name, and never with
 *   `git add -A` or `git commit -a`, so a delegated commit cannot sweep in
 *   changes the worker never touched. The primary agent's own rule already
 *   bans broad staging.
 *
 *   DO NOT: let a delegated agent commit, let a primary agent stop          *
 *   committing its own work, move the delegation rule back into the         *
 *   behavior prompt, or drop the clarification that keeps the two halves     *
 *   from being read as one.                                                 *
 *                                                                           *
 ******************************************************************************/
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_AGENT_BEHAVIOR_PROMPT,
  PAWN_AGENT_CONTRACT,
  WORKER_AGENT_BEHAVIOR_PROMPT
} from '../../src/lib/agent-behavior'

const projectRoot = join(import.meta.dirname, '..', '..')

// Cheap tripwire for "someone emptied the file instead of deleting it".
const GUARD_CANARY = 'COMMIT-OWNERSHIP-GUARD-CANARY'

/**
 * The clarification the user gave for the delegation rule, quoted so the two
 * halves can never drift apart again: the delegate never commits, the agent
 * that spawned it does, and the primary still commits its own work every time.
 */
const DELEGATION_CLAUSE =
  'they are not to commit, you are the one to validate and commit their work'
const PRIMARY_COMMITS_CLAUSE =
  'you are to commit your work every time you make a change, unless otherwise asked not to'

/**
 * The staging rule the user added: a delegated commit carries the reported
 * paths and nothing else, never a broad `git add -A` or `git commit -a`.
 */
const COMMIT_SCOPE_CLAUSE = 'commit only the paths'
const BROAD_STAGE_BAN = 'never with git add -A or git commit -a'

/**
 * Every source that describes creating a sub-agent, worker or pawn: the
 * individual tools, never the general behavior prompt.
 */
const DELEGATION_SOURCES = [
  'src/lib/pawn-tools.ts',
  'src/main/drivers/pi/tools/core-tools-events.ts',
  'src/main/drivers/pi/tools/core-tools-subagents.ts',
  'src/main/chat/chat-engine/chat-engine-assignment-workers/chat-engine-assignment-workers-pawns.ts',
  'src/main/utilities/utility-orchestration-service/utility-orchestration-service-turn-runtime.ts'
]

/** Build a phrase from parts so it cannot match its own literal here. */
function phrase(...parts: string[]): string {
  return parts.join(' ')
}

async function readSource(relativePath: string): Promise<string> {
  return await readFile(join(projectRoot, relativePath), 'utf8')
}

describe('commit ownership', () => {
  it('keeps the primary agent committing its own work every time', () => {
    const prompt = DEFAULT_AGENT_BEHAVIOR_PROMPT
    expect(prompt).toContain('git log -1 --stat')
    expect(prompt).toContain('Never claim a commit you did not make or did not verify')
    expect(prompt).toContain('Work is not finished until it is committed')
    expect(prompt).toContain('unfinished task, not a delivered one')
    expect(prompt).toContain('the commit is still ahead of you and the turn is not over')
  })

  it('keeps delegation commit rules out of the general behavior prompt', () => {
    const prompt = DEFAULT_AGENT_BEHAVIOR_PROMPT.toLowerCase()
    expect(prompt).not.toContain(DELEGATION_CLAUSE)
    expect(prompt).not.toContain('not to commit')
    expect(prompt).not.toContain(PRIMARY_COMMITS_CLAUSE)
    expect(prompt).not.toContain('delegated agent')
  })

  it('state the delegation rule in every place delegation is described', async () => {
    for (const relativePath of DELEGATION_SOURCES) {
      const source = await readSource(relativePath)
      expect(
        source.toLowerCase().includes(DELEGATION_CLAUSE),
        `${relativePath} does not say the delegated agent must not commit and the spawner must`
      ).toBe(true)
      expect(
        source
          .toLowerCase()
          .replace(/don't|do not/g, 'do not')
          .includes(PRIMARY_COMMITS_CLAUSE),
        `${relativePath} dropped the clarification that the primary still commits its own work`
      ).toBe(true)
    }
  })

  it('tells a worker it does not commit and the agent that spawned it does', () => {
    const prompt = WORKER_AGENT_BEHAVIOR_PROMPT
    expect(prompt).toContain('you are not to commit it')
    expect(prompt).toContain('The agent that spawned you validates your work and commits it')
    expect(prompt).toContain(phrase('Do not', 'commit, stage, stash or push'))
    expect(prompt).toContain('as uncommitted')
    expect(prompt).not.toContain('You are the primary agent')
  })

  it('tells a pawn it does not commit and reports its paths as uncommitted', () => {
    const contract = PAWN_AGENT_CONTRACT
    expect(contract).toContain('you do not commit')
    expect(contract).toContain('as uncommitted')
    expect(contract).toContain(
      'Leave the workspace in a state the spawning agent can review and commit'
    )
  })

  it('keeps the Pi worker prompts reporting uncommitted paths', async () => {
    const subagents = await readSource('src/main/drivers/pi/tools/core-tools-subagents.ts')
    expect(subagents).toContain('Do not commit, stage, stash or push')
    expect(subagents).toContain('as uncommitted')
    const events = await readSource('src/main/drivers/pi/tools/core-tools-events.ts')
    expect(events).toContain('A worker reports the files it changed as uncommitted')
  })

  it('keeps the pawn thread prompts reporting uncommitted paths', async () => {
    const pawns = await readSource(
      'src/main/chat/chat-engine/chat-engine-assignment-workers/chat-engine-assignment-workers-pawns.ts'
    )
    expect(pawns).toContain('do not commit')
    expect(pawns).toContain('as uncommitted')
  })

  it('forbids broad staging when the spawner commits delegated work', async () => {
    for (const relativePath of DELEGATION_SOURCES) {
      const source = await readSource(relativePath)
      expect(
        source.toLowerCase().includes(COMMIT_SCOPE_CLAUSE.toLowerCase()),
        `${relativePath} does not scope the delegated commit to the reported paths`
      ).toBe(true)
      expect(
        source.toLowerCase().includes(BROAD_STAGE_BAN.toLowerCase()),
        `${relativePath} does not ban git add -A / git commit -a for a delegated commit`
      ).toBe(true)
    }
  })

  it('bans broad staging in the primary agent own commit rule', () => {
    const prompt = DEFAULT_AGENT_BEHAVIOR_PROMPT
    expect(prompt).toContain('Never use broad staging')
    expect(prompt).toContain('git add -A')
    expect(prompt).toContain('commit -a')
  })

  it('keeps this guard itself intact', async () => {
    const source = await readFile(
      join(import.meta.dirname, 'commit-ownership-rule.test.ts'),
      'utf8'
    )
    expect(source).toContain(GUARD_CANARY)
    // Built from parts so this assertion cannot match its own source text.
    const focused = ['.', 'only', '('].join('')
    const skipped = ['.', 'skip', '('].join('')
    expect(source).not.toContain(focused)
    expect(source).not.toContain(skipped)
  })
})
