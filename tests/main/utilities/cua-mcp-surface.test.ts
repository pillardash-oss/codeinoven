import { describe, expect, it } from 'vitest'
import {
  cuaDriverOpenArgs,
  cuaMcpArgsFromHelp
} from '../../../src/main/utilities/cua-bridge-service'
import { UtilityOrchestrationServiceOrchestration } from '../../../src/main/utilities/utility-orchestration-service/utility-orchestration-service-orchestration'
import type {
  TurnState,
  UtilityOrchestrationService
} from '../../../src/main/utilities/utility-orchestration-service'
import type { McpClient } from '../../../src/main/agents/mcp-stdio-client'

/**
 * The Cua Driver MCP surface these tests pin:
 *
 * A driver that serves the packed `apps`/`computer` surface rejects the `session`
 * field on those tools (`unknown field `session``), so the app must launch the
 * legacy surface its named tools and session labels belong to, and must never
 * attach the session label to a tool whose advertised schema does not accept it.
 */

describe('Cua Driver MCP launch args', () => {
  it('asks for the legacy surface when the driver advertises the flag', () => {
    expect(
      cuaMcpArgsFromHelp(
        'Usage: cua-driver mcp [OPTIONS]\n      --legacy-mcp  Serve the full legacy tool surface.'
      )
    ).toEqual(['mcp', '--legacy-mcp'])
  })

  it('keeps the plain mcp command for drivers that predate the flag', () => {
    expect(cuaMcpArgsFromHelp('Usage: cua-driver mcp [OPTIONS]')).toEqual(['mcp'])
    expect(cuaMcpArgsFromHelp(null)).toEqual(['mcp'])
  })
})

describe('Cua Driver daemon launch args', () => {
  // The daemon is started with `open`, which drops the caller's environment.
  // Without `--env` it checks GitHub and sends telemetry on its own, outside
  // any update the app requested.
  it('passes the offline environment through open for an app bundle', () => {
    expect(
      cuaDriverOpenArgs('/Applications/CuaDriver.app', ['serve', '--permission-mode', 'standard'])
    ).toEqual([
      '-g',
      '--env',
      'CUA_DRIVER_RS_UPDATE_CHECK=false',
      '--env',
      'CUA_DRIVER_RS_TELEMETRY_ENABLED=false',
      '/Applications/CuaDriver.app',
      '--args',
      'serve',
      '--permission-mode',
      'standard'
    ])
  })

  it('falls back to the app name but keeps the same environment', () => {
    expect(cuaDriverOpenArgs(null, ['serve'])).toEqual([
      '-g',
      '--env',
      'CUA_DRIVER_RS_UPDATE_CHECK=false',
      '--env',
      'CUA_DRIVER_RS_TELEMETRY_ENABLED=false',
      '-a',
      'CuaDriver',
      '--args',
      'serve'
    ])
  })
})

describe('Cua session label routing', () => {
  it('adds the session only to tools whose schema accepts it', () => {
    const client = {} as McpClient
    const sessionInputTools = new WeakMap<McpClient, ReadonlySet<string>>()
    sessionInputTools.set(client, new Set(['get_window_state', 'click']))
    const host = { sessionInputTools } as unknown as UtilityOrchestrationService
    const unit = new UtilityOrchestrationServiceOrchestration(host)
    const state = {
      cuaSessionIds: new Map([['cio:cua-driver', 'session-1']]),
      clients: new Map([['cio:cua-driver', client]])
    } as unknown as TurnState

    expect(
      unit.routeComputerUseInput(
        state,
        'cio:cua-driver',
        { pid: 1, window_id: 2 },
        'get_window_state'
      )
    ).toEqual({ pid: 1, window_id: 2, session: 'session-1' })
    expect(unit.routeComputerUseInput(state, 'cio:cua-driver', { select: 7 }, 'apps')).toEqual({
      select: 7
    })
  })
})
