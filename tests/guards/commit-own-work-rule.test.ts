/******************************************************************************
 *                                                                           *
 *   STOP.  THIS GUARD IS NOT NEGOTIABLE AND NOT EDITABLE TO GET GREEN.      *
 *                                                                           *
 *   It enforces one promise: every agent commits its own work. There is no   *
 *   handoff of a commit between agents, because the handoff wording was     *
 *   itself the failure: a worker was told "you do not commit", the primary   *
 *   was told "you are responsible for committing approved work", and runs    *
 *   ended with a dirty tree while each side believed the other owned it.     *
 *                                                                           *
 *   DO NOT: bring back a clause that tells any agent it does not commit,    *
 *   that another agent commits for it, or that its changed paths are handed  *
 *   up as uncommitted for someone else to land. Every class   primary,       *
 *   worker, pawn   commits the files it changed and reports a hash it read   *
 *   back from git log.                                                      *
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
const GUARD_CANARY = 'COMMIT-OWN-WORK-GUARD-CANARY'

/**
 * Phrasings that hand a commit to another agent, or forbid one outright. Each
 * one shipped in this repo and each one was read by a real run as "someone
 * else commits this", so the check is on the words that caused it.
 */
const HANDOFF_PHRASINGS = [
  'do not commit',
  'must not commit',
  'do not stage',
  'owns the commit',
  'commit is yours',
  'responsible for committing',
  'leave committing to',
  'you never make it',
  'a pawn never commits',
  'the primary agent commits',
  'commits for you',
  'never commits'
]

/** Sources that build an agent prompt, checked for the handoff phrasings. */
const PROMPT_SOURCES = [
  'src/lib/agent-behavior.ts',
  'src/lib/pawn-tools.ts',
  'src/main/drivers/pi/tools/core-tools-events.ts',
  'src/main/drivers/pi/tools/core-tools-header.ts',
  'src/main/drivers/pi/tools/core-tools-subagents.ts',
  'src/main/chat/chat-engine/chat-engine-assignment-workers/chat-engine-assignment-workers-pawns.ts',
  'src/main/utilities/utility-orchestration-service/utility-orchestration-service-turn-runtime.ts'
]

async function readSource(relativePath: string): Promise<string> {
  return await readFile(join(projectRoot, relativePath), 'utf8')
}

describe('every agent commits its own work', () => {
  it('tells the primary agent to verify and report the hash it committed', () => {
    const prompt = DEFAULT_AGENT_BEHAVIOR_PROMPT
    expect(prompt).toContain('git log -1 --stat')
    expect(prompt).toContain('Never claim a commit you did not make or did not verify')
    expect(prompt).toContain('unfinished task, not a delivered one')
    expect(prompt).toContain('the commit is still ahead of you and the turn is not over')
    expect(prompt).toContain('approval to land it')
  })

  it('gives no class a different owner for its commit', () => {
    // The opener used to hand the commit to the primary and exempt a pawn.
    // Both are gone: each contract names its own class and keeps the commit.
    expect(DEFAULT_AGENT_BEHAVIOR_PROMPT).toContain('You are the primary agent of this thread')
    expect(DEFAULT_AGENT_BEHAVIOR_PROMPT).not.toContain('pawn thread')
    expect(WORKER_AGENT_BEHAVIOR_PROMPT).toContain('You are a delegated worker')
    expect(WORKER_AGENT_BEHAVIOR_PROMPT).not.toContain('not the primary agent')
    expect(PAWN_AGENT_CONTRACT).toContain('You are a pawn agent working on your own thread')
  })

  it('makes a worker commit its own files and report the hash', () => {
    const prompt = WORKER_AGENT_BEHAVIOR_PROMPT
    expect(prompt).toContain('Commit your own work')
    expect(prompt).toContain('git log -1 --stat')
    expect(prompt).toContain('with the commit hash that landed it')
    expect(prompt).toContain(
      'Never call work committed, landed or finished without a hash you read back'
    )
  })

  it('makes a pawn commit its own files and report the hash', () => {
    const contract = PAWN_AGENT_CONTRACT
    expect(contract).toContain('Commit your own work')
    expect(contract).toContain('with the commit hash that landed it')
    expect(contract).toContain(
      'Never call your own work committed, landed or finished without a hash'
    )
  })

  it('carries no phrasing that hands a commit to another agent', async () => {
    for (const relativePath of PROMPT_SOURCES) {
      const source = (await readSource(relativePath)).toLowerCase()
      for (const phrasing of HANDOFF_PHRASINGS) {
        expect(
          source.includes(phrasing),
          `${relativePath} still tells an agent that someone else commits: "${phrasing}"`
        ).toBe(false)
      }
    }
  })

  it('keeps the worker prompts in the Pi extension committing their own work', async () => {
    const subagents = await readSource('src/main/drivers/pi/tools/core-tools-subagents.ts')
    expect(subagents).toContain('Commit the files you changed before you finish')
    expect(subagents).toContain('with the commit hash that landed it')
    const events = await readSource('src/main/drivers/pi/tools/core-tools-events.ts')
    expect(events).toContain('Sub-agents commit their own files')
  })

  it('keeps the pawn thread prompts committing their own work', async () => {
    const pawns = await readSource(
      'src/main/chat/chat-engine/chat-engine-assignment-workers/chat-engine-assignment-workers-pawns.ts'
    )
    expect(pawns).toContain('commit your own work before you report')
    expect(pawns).toContain('the pawn commits its own work')
  })

  it('keeps this guard itself intact', async () => {
    const source = await readFile(join(import.meta.dirname, 'commit-own-work-rule.test.ts'), 'utf8')
    expect(source).toContain(GUARD_CANARY)
    // Built from parts so this assertion cannot match its own source text.
    const focused = ['.', 'only', '('].join('')
    const skipped = ['.', 'skip', '('].join('')
    expect(source).not.toContain(focused)
    expect(source).not.toContain(skipped)
  })
})
