import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MCP_OAUTH_CLIENT_METADATA_URL,
  MCP_OAUTH_CLIENT_LOGO_URL,
  mcpOAuthClientMetadata,
  mcpOAuthClientMetadataDocument
} from '../../src/lib/mcp-oauth'

describe('MCP OAuth client metadata document', () => {
  it('publishes the same branded metadata the app identifies with', () => {
    const document = JSON.parse(
      readFileSync(join(process.cwd(), 'resources', 'oauth', 'client.json'), 'utf-8')
    ) as unknown
    expect(document).toEqual(mcpOAuthClientMetadata())
    expect(mcpOAuthClientMetadata()).toMatchObject({
      client_name: 'CodeInOven',
      client_uri: 'https://codeinoven.com',
      logo_uri: MCP_OAUTH_CLIENT_LOGO_URL,
      policy_uri: 'https://codeinoven.com/privacy',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code']
    })
  })

  it('uses the document only when the server supports it for public clients', () => {
    const redirectUrl = 'http://127.0.0.1:45963/callback'
    expect(
      mcpOAuthClientMetadataDocument(
        {
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: ['none']
        },
        redirectUrl
      )
    ).toEqual({ url: MCP_OAUTH_CLIENT_METADATA_URL, redirectUrl })
    expect(
      mcpOAuthClientMetadataDocument(
        {
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: ['client_secret_basic']
        },
        redirectUrl
      )
    ).toBeUndefined()
    expect(
      mcpOAuthClientMetadataDocument({ client_id_metadata_document_supported: false }, redirectUrl)
    ).toBeUndefined()
    expect(
      mcpOAuthClientMetadataDocument(
        {
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: ['none']
        },
        'http://127.0.0.1:9999/callback'
      )
    ).toBeUndefined()
  })
})
