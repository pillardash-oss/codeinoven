import { describe, expect, it } from 'vitest'

import {
  GATEWAY_CAPABILITY_ID,
  GATEWAY_TOOLS,
  PROCESS_START_TOOL_NAME,
  UTILITY_INVOKE_TOOL_NAME
} from '../../src/lib/gateway-tools'
import { PAWN_AGENT_TOOL_NAME } from '../../src/lib/pawn-tools'
import {
  GATEWAY_TOOL_SEARCH_LIMIT,
  gatewayToolsForQuery
} from '../../src/lib/gateway-tool-discovery'

/**
 * An app-owned tool the harness does not register natively must still be
 * findable.
 *
 * A pi thread was told to hand overflow work to a pawn agent, looked for
 * `cio_pawn_agent`, and the search answered with eight unrelated utilities,
 * `notFound: false`, and no mention of the tool, so the model reported that no
 * such tool existed in its harness and split the work a different way. The tool
 * had in fact been granted for that turn and was callable through `cio:gateway`.
 * These assertions hold the discovery step: the tool is named, the path that
 * reaches it is spelled out, and a tool the turn was not granted is never
 * advertised.
 */
describe('app-owned gateway tools in a capability search', () => {
  it('finds a pawn agent when the query is the tool name', () => {
    const tools = gatewayToolsForQuery(PAWN_AGENT_TOOL_NAME, GATEWAY_TOOLS)
    expect(tools.map(({ id }) => id)).toContain(PAWN_AGENT_TOOL_NAME)
  })

  it('finds a pawn agent from a natural-language request', () => {
    for (const query of [
      'pawn agent worker thread',
      'spawn a pawn worker on another harness',
      'a background worker thread that answers only to me'
    ]) {
      expect(
        gatewayToolsForQuery(query, GATEWAY_TOOLS).map(({ id }) => id),
        query
      ).toContain(PAWN_AGENT_TOOL_NAME)
    }
  })

  it('says the tool is reached through the gateway, never activated', () => {
    const pawn = gatewayToolsForQuery(PAWN_AGENT_TOOL_NAME, GATEWAY_TOOLS).find(
      ({ id }) => id === PAWN_AGENT_TOOL_NAME
    )
    expect(pawn?.callDirectly).toBe(false)
    expect(pawn?.loadThrough).toBe(GATEWAY_CAPABILITY_ID)
    expect(pawn?.description).toContain(UTILITY_INVOKE_TOOL_NAME)
    expect(pawn?.description).toContain(GATEWAY_CAPABILITY_ID)
    expect(pawn?.description).toContain('never activated')
  })

  it('never advertises a tool the turn was not granted', () => {
    const grantedWithoutPawn = GATEWAY_TOOLS.filter(({ name }) => name !== PAWN_AGENT_TOOL_NAME)
    expect(
      gatewayToolsForQuery(PAWN_AGENT_TOOL_NAME, grantedWithoutPawn).map(({ id }) => id)
    ).not.toContain(PAWN_AGENT_TOOL_NAME)
  })

  it('leaves the native core tools and the process tools to their own answers', () => {
    for (const query of ['stop the dev server on port 5173', 'list processes', 'ask the user']) {
      expect(
        gatewayToolsForQuery(query, GATEWAY_TOOLS).map(({ id }) => id),
        query
      ).not.toContain(PROCESS_START_TOOL_NAME)
    }
  })

  it('stays out of a search that names no app-owned tool', () => {
    for (const query of ['svelte documentation', 'postgres backup', 'image descriptor', '']) {
      expect(gatewayToolsForQuery(query, GATEWAY_TOOLS), query).toEqual([])
    }
  })

  it('bounds how many tools one answer may name', () => {
    expect(gatewayToolsForQuery('agent', GATEWAY_TOOLS).length).toBeLessThanOrEqual(
      GATEWAY_TOOL_SEARCH_LIMIT
    )
  })
})
