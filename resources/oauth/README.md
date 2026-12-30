# Public MCP OAuth client metadata

Serve these files from `https://codeinoven.com` so authorization servers that
support Client ID Metadata Documents can recognize CodeInOven without a
per-server registration:

| URL | File | Content type |
| --- | --- | --- |
| `/oauth/client.json` | `resources/oauth/client.json` | `application/json` |
| `/oauth/icon.svg` | `resources/oauth/icon.svg` | `image/svg+xml` |

The app identifies with `https://codeinoven.com/oauth/client.json` when a
server advertises `client_id_metadata_document_supported` and accepts public
clients. Servers that support neither CIMD nor dynamic registration fall back to
the client ID and redirect URI fields shown on the MCP sign-in card and in
Utilities.
