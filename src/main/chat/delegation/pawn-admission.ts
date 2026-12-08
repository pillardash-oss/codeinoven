/**
 * How many pawn runs one account should carry in flight at once.
 *
 * A recommendation, never a ceiling: a spawn past it still starts. A provider's
 * rate limit is per account, not per thread, and every pawn starts its own
 * request. Eleven pawns spawned onto one account in one turn is how a working
 * plan became eleven `429 rate_limit_error` threads in six seconds: ten of them
 * never ran a single step, and the person then had eleven failed runs to read,
 * retry or clean up.
 *
 * Four is the batch that fits beside the spawning thread's own turn and a retry,
 * so a plan larger than four runs in batches: spawn four, read their reports,
 * then start the next four. Nothing refuses the fifth spawn, because how much
 * parallel work an account can carry is the spawning agent's call.
 */
export const RECOMMENDED_PARALLEL_PAWN_RUNS_PER_ACCOUNT = 4

/**
 * What to tell the agent when its spawn goes past the recommended batch, or null
 * when the account is still inside it.
 *
 * Pure so the rule can be tested without a database: the count is supplied by the
 * caller, which reads it from the threads the app already tracks. It never
 * refuses anything; the spawn it describes has already started.
 */
export function pawnBatchAdvisory(input: {
  running: number
  harnessId: string
  accountId?: string
  limit?: number
}): string | null {
  const limit = input.limit ?? RECOMMENDED_PARALLEL_PAWN_RUNS_PER_ACCOUNT
  if (input.running < limit) return null
  const account = input.accountId ? `account ${input.accountId}` : 'the default account'
  return [
    `This account (${account} on ${input.harnessId}) is already running ${input.running} pawn agents, past the recommended batch of ${limit} at a time.`,
    'The spawn started anyway: four is a recommendation, not a cap, so nothing was refused.',
    'A rate limit belongs to the account, so a batch this large can turn into runs that fail before they start. Prefer batches of up to four: spawn four, let them report, then start the next four, or name a different `account_id` (or another `oven`) to spread the work.'
  ].join(' ')
}
