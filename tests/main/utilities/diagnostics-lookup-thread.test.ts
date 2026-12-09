import { describe, expect, it } from 'vitest'

import { lookupThreadQuery } from '../../../src/main/utilities/utility-orchestration-service/utility-orchestration-service-diagnostics'

/**
 * The identifier a `lookup_thread` call asks about.
 *
 * `query` is the documented field, but `thread_id` is the one `read_messages`
 * takes, and a model holding an id reached for it there. Refusing it answered
 * "query is invalid" and cost a whole round trip per attempt, three times in the
 * conversation this was found in, without teaching anything about the thread.
 */
describe('the identifier lookup_thread uses', () => {
  it('takes query when the caller passes it', () => {
    expect(lookupThreadQuery({ action: 'lookup_thread', query: 'Milogs schema' })).toBe(
      'Milogs schema'
    )
  })

  it('takes thread_id when query is absent', () => {
    expect(
      lookupThreadQuery({ action: 'lookup_thread', thread_id: '1fc81e2bdaf3b15b173d1b20' })
    ).toBe('1fc81e2bdaf3b15b173d1b20')
  })

  it('prefers query when both are present', () => {
    expect(lookupThreadQuery({ query: 'exact title', thread_id: '1fc81e2bdaf3b15b173d1b20' })).toBe(
      'exact title'
    )
  })

  it('still refuses a lookup with no identifier at all', () => {
    expect(() => lookupThreadQuery({ action: 'lookup_thread' })).toThrow(/query is invalid/)
  })

  it('still refuses an empty or non-string identifier', () => {
    expect(() => lookupThreadQuery({ thread_id: '   ' })).toThrow(/query is invalid/)
    expect(() => lookupThreadQuery({ query: 7 })).toThrow(/query is invalid/)
  })
})
