import { describe, expect, it } from 'vitest'
import {
  RECOMMENDED_PARALLEL_PAWN_RUNS_PER_ACCOUNT,
  pawnBatchAdvisory
} from '../../../src/main/chat/delegation/pawn-admission'

/**
 * Eleven pawns on one account is how a plan became eleven 429s.
 *
 * A provider rate limit belongs to the account, so a batch that large starts runs
 * that fail before their first step. Four at a time is the recommendation, and a
 * spawn past it still starts: the note tells the agent to batch the next one
 * instead of silently spending its account's limit.
 */

describe('pawnBatchAdvisory', () => {
  it('says nothing while the account is inside the recommended batch', () => {
    expect(pawnBatchAdvisory({ running: 0, harnessId: 'pi', accountId: 'cio-1' })).toBeNull()
    expect(
      pawnBatchAdvisory({
        running: RECOMMENDED_PARALLEL_PAWN_RUNS_PER_ACCOUNT - 1,
        harnessId: 'pi'
      })
    ).toBeNull()
  })

  it('notes a spawn that goes past the recommended batch without refusing it', () => {
    const advisory = pawnBatchAdvisory({
      running: RECOMMENDED_PARALLEL_PAWN_RUNS_PER_ACCOUNT,
      harnessId: 'pi',
      accountId: 'cio-1'
    })
    expect(advisory).not.toBeNull()
    expect(advisory).toContain('The spawn started anyway')
    expect(advisory).toContain('recommendation, not a cap')
  })

  it('names the account, the count and the batch so the note is actionable', () => {
    const advisory = pawnBatchAdvisory({ running: 11, harnessId: 'pi', accountId: 'cio-1' })
    expect(advisory).toContain('account cio-1 on pi')
    expect(advisory).toContain('already running 11 pawn agents')
    expect(advisory).toContain(
      `recommended batch of ${RECOMMENDED_PARALLEL_PAWN_RUNS_PER_ACCOUNT} at a time`
    )
  })

  it('tells the agent to batch the work and to spread it across accounts', () => {
    const advisory = pawnBatchAdvisory({ running: 4, harnessId: 'pi', accountId: 'cio-1' })
    expect(advisory).toContain('batches of up to four')
    expect(advisory).toContain('account_id')
    expect(advisory).toContain('next four')
  })

  it('honours an explicit recommendation', () => {
    expect(pawnBatchAdvisory({ running: 2, harnessId: 'pi', limit: 5 })).toBeNull()
    expect(pawnBatchAdvisory({ running: 5, harnessId: 'pi', limit: 5 })).not.toBeNull()
  })
})
