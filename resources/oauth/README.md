# Public MCP OAuth client metadata

Serve these files from `https://codeinoven.com` so authorization servers that
support Client ID Metadata Documents can recognize CodeInOven without a
per-server registration:

| URL                  | File                            | Content type       |
| -------------------- | ------------------------------- | ------------------ |
| `/oauth/client.json` | `resources/oauth/client.json`   | `application/json` |
| `/oauth/icon.svg`    | `resources/oauth/icon.svg`      | `image/svg+xml`    |
| `/oauth/callback`    | `resources/oauth/callback.html` | `text/html`        |

The app identifies with `https://codeinoven.com/oauth/client.json` when a
server advertises `client_id_metadata_document_supported` and accepts public
clients. Servers that support neither CIMD nor dynamic registration fall back to
the client ID and redirect URI fields shown on the MCP sign-in card and in
Utilities.

Meta requires an HTTPS redirect URI on a registered app domain, so the Meta Ads
MCP server authorizes against `https://codeinoven.com/oauth/callback?port=<port>`.
The callback page forwards the query to `http://127.0.0.1:<port>/callback`, the
same loopback listener that handles every other MCP server. The Meta app ID is
`2267124124209653` and its valid OAuth redirect URIs cover ports 45963 through 45966.
