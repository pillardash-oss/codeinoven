import type { AgentMessage } from '../../../lib/types'
import { mapOpenCodeV2Messages } from '../opencode-v2/v2-messages'
import { recordValue, stringValue } from '../opencode-v2/v2-values'
import {
  MESSAGE_PAGE_LIMIT,
  MESSAGE_PAGE_SIZE,
  MODEL_DISCOVERY_TIMEOUT_MS
} from './opencode-v2-driver-constants'
import type { ServerHandle } from './opencode-v2-driver-types'

export async function fetchOpenCodeV2Messages(
  handle: ServerHandle,
  sessionId: string
): Promise<AgentMessage[]> {
  const messages: AgentMessage[] = []
  let cursor: string | undefined
  for (let page = 0; page < MESSAGE_PAGE_LIMIT; page += 1) {
    // V2 rejects a cursor combined with `order` ("Cursor cannot be combined
    // with order"), so only the first page states its direction; every later
    // page is addressed purely by the cursor, which carries the order the
    // first page established.
    const query = cursor
      ? new URLSearchParams({ cursor })
      : new URLSearchParams({ order: 'asc', limit: String(MESSAGE_PAGE_SIZE) })
    const response = await handle.client.json(
      `/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`,
      { timeoutMs: MODEL_DISCOVERY_TIMEOUT_MS }
    )
    messages.push(...mapOpenCodeV2Messages(response))
    const next = readNextCursor(response)
    if (!next || next === cursor) break
    cursor = next
  }
  return messages
}

/** Read the opaque `cursor.next` of a paginated V2 page. */
function readNextCursor(payload: unknown): string | undefined {
  return stringValue(recordValue(recordValue(payload)?.['cursor'])?.['next'])
}
