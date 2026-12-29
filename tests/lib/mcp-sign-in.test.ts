import { describe, expect, it } from 'vitest'
import {
  MCP_SIGN_IN_COMPLETED_ANSWER,
  MCP_SIGN_IN_DECLINED_ANSWER,
  mcpSignInResolution
} from '../../src/lib/mcp-sign-in'
import {
  mcpSignInAlternativeFailure,
  mcpSignInDeclinedFailure
} from '../../src/main/utilities/mcp-connection'

describe('MCP sign-in answers', () => {
  it('settles a completed sign-in only on the completion answer', () => {
    expect(mcpSignInResolution([[MCP_SIGN_IN_COMPLETED_ANSWER]])).toEqual({ status: 'signed_in' })
  })

  it('treats a decline, dismissal or expiry as a decline', () => {
    expect(mcpSignInResolution([[MCP_SIGN_IN_DECLINED_ANSWER]])).toEqual({ status: 'declined' })
    expect(mcpSignInResolution([[]])).toEqual({ status: 'declined' })
    expect(mcpSignInResolution(undefined)).toEqual({ status: 'declined' })
  })

  it('carries the user alternative through word for word', () => {
    expect(mcpSignInResolution([['  Use the local mirror instead  ']])).toEqual({
      status: 'alternative',
      instruction: 'Use the local mirror instead'
    })
  })
})

describe('MCP sign-in failures', () => {
  const connection = {
    config: { transport: 'http' as const, url: 'https://mcp.example/mcp' },
    environment: {},
    owner: { name: 'Reporting', credentials: [] }
  }
  const refusal = new Error('401 unauthorized')

  it('tells the agent to continue without the server after a decline', () => {
    const error = mcpSignInDeclinedFailure(connection, refusal)
    expect(error.message).toContain('user declined the sign-in')
    expect(error.message).toContain('Continue without its tools')
  })

  it('hands the user alternative instruction to the agent verbatim', () => {
    const error = mcpSignInAlternativeFailure(connection, refusal, 'Use the local mirror instead')
    expect(error.message).toContain('user declined the sign-in')
    expect(error.message).toContain("user's alternative instruction")
    expect(error.message).toContain('Use the local mirror instead')
  })
})
