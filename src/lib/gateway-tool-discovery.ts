/**
 * App-owned gateway tools a capability search must be able to name.
 *
 * A gateway tool that a harness does not register as a native tool is still
 * granted for the turn and still callable through `cio:gateway`; only the
 * discovery step was missing. A thread asked about a pawn agent, searched for
 * it, and the answer carried eight unrelated utilities with `notFound: false`
 * and no mention of `cio_pawn_agent`, so the model reported that the tool did
 * not exist in its harness and split the work a different way. Discovery has to
 * answer for app-owned tools too, and it has to say how to call one.
 *
 * What it must never do is advertise a tool the turn was not granted: `granted`
 * is the turn's own filtered list, the same one the gateway enforces, so a
 * search can only ever name something a call would actually accept.
 */

import {
  CORE_GATEWAY_TOOL_NAMES,
  GATEWAY_CAPABILITY_ID,
  UTILITY_INVOKE_TOOL_NAME,
  type GatewayToolDefinition
} from './gateway-tools'

/** How many app-owned tools one search result may name. */
export const GATEWAY_TOOL_SEARCH_LIMIT = 3

/** A gateway tool a search matched, with the path that reaches it. */
export interface GatewayToolSearchEntry {
  id: string
  kind: 'tool'
  name: string
  /**
   * False because the tool is reached through the gateway capability, not by
   * its own name. A harness may also register it natively; this entry describes
   * the path that works everywhere.
   */
  callDirectly: false
  /** The gateway capability id a caller loads this tool through. */
  loadThrough: string
  description: string
}

/** Name fragments that say nothing about which tool is meant. */
const UNINFORMATIVE_NAME_TOKENS: ReadonlySet<string> = new Set(['cio', 'tool', 'tools'])

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 1)
}

function nameTokens(name: string): string[] {
  return tokens(name).filter((token) => !UNINFORMATIVE_NAME_TOKENS.has(token))
}

/** The first sentence of a tool description, bounded, as the entry's purpose line. */
function purposeLine(description: string): string {
  const firstSentence = description.split(/(?<=\.)\s/u)[0] ?? description
  const cleaned = firstSentence.replace(/\s+/gu, ' ').trim()
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned
}

function callPath(name: string): string {
  return (
    `App-owned tool, not a native tool in every session: it is granted this turn and reachable through the ` +
    `built-in ${GATEWAY_CAPABILITY_ID} capability, already active. Load its schema with ` +
    `${UTILITY_INVOKE_TOOL_NAME} using utility_id "${GATEWAY_CAPABILITY_ID}", operation "catalog", input ` +
    `{names:["${name}"]}, then run it with operation "call" and input ` +
    `{tool:"${name}",arguments:{...}}. It is a tool, not a utility, so it is never activated.`
  )
}

interface ScoredTool {
  definition: GatewayToolDefinition
  exact: boolean
  nameHits: number
  descriptionHits: number
}

function scoreTool(definition: GatewayToolDefinition, queryTokens: string[]): ScoredTool {
  const normalizedQuery = queryTokens.join(' ')
  const name = definition.name.toLowerCase()
  const ownNameTokens = new Set(nameTokens(name))
  const description = definition.description.toLowerCase()
  return {
    definition,
    exact: normalizedQuery === name,
    nameHits: queryTokens.filter((token) => ownNameTokens.has(token)).length,
    descriptionHits: queryTokens.filter((token) => token.length > 3 && description.includes(token))
      .length
  }
}

/**
 * The app-owned gateway tools a search query names, most specific first.
 *
 * A query about a process is answered by the process tools themselves and a
 * query about a browser by the browser entry, so those stay out of this: what
 * this covers is every other granted app-owned tool, including the worker
 * shapes a harness may not have registered natively.
 */
export function gatewayToolsForQuery(
  query: string,
  granted: readonly GatewayToolDefinition[]
): GatewayToolSearchEntry[] {
  const queryTokens = tokens(query)
  if (queryTokens.length === 0) return []
  const scored = granted
    .filter((definition) => !CORE_GATEWAY_TOOL_NAMES.has(definition.name))
    .map((definition) => scoreTool(definition, queryTokens))
    .filter(({ exact, nameHits, descriptionHits }) => exact || nameHits > 0 || descriptionHits >= 3)
    .sort(
      (left, right) =>
        Number(right.exact) - Number(left.exact) ||
        right.nameHits - left.nameHits ||
        right.descriptionHits - left.descriptionHits ||
        left.definition.name.localeCompare(right.definition.name)
    )
    .slice(0, GATEWAY_TOOL_SEARCH_LIMIT)
  return scored.map(({ definition }) => ({
    id: definition.name,
    kind: 'tool',
    name: definition.name,
    callDirectly: false,
    loadThrough: GATEWAY_CAPABILITY_ID,
    description: `${callPath(definition.name)} ${purposeLine(definition.description)}`
  }))
}
