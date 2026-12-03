# MCP server example (TypeScript)

A protected MCP server that accepts access tokens from dummyoauth's mock MCP authorization server. Use it to see the
whole MCP authorization flow working, then copy the parts you need into your own server.

What it shows:

- **Discovery:** serves Protected Resource Metadata (RFC 9728) at
  `/.well-known/oauth-protected-resource/mcp`, pointing at your dummyoauth issuer.
- **401 challenge:** unauthenticated requests get `WWW-Authenticate: Bearer ... resource_metadata="..."`.
- **Token validation:** signature against the JWKS, `iss`, `aud` (this server's URI), `exp` and `typ: at+jwt`, using
  `jose` and the official MCP SDK's `requireBearerAuth`.
- **Step-up:** the `read_note` tool needs the `mcp:resources` scope. Without it the server answers 403
  `insufficient_scope`, and the client can re-authorize with the wider scope.

Development and test only.

## Setup

1. In the dummyoauth dashboard, add the **MCP authorization server** provider to your project.
2. Under **MCP resources**, register `http://localhost:8787/mcp` with scopes `mcp:tools mcp:resources`.
3. Copy the **Issuer** from the same page into `.env`:

   ```bash
   cp .env.example .env
   # edit DUMMYOAUTH_ISSUER
   pnpm install
   pnpm dev
   ```

4. Connect a client. With [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

   ```bash
   npx @modelcontextprotocol/inspector
   ```

   Choose transport **Streamable HTTP**, URL `http://localhost:8787/mcp`, and run its OAuth flow. Inspector discovers
   dummyoauth from the 401, registers itself (or uses a client you created), and you log in as a dummy user on the
   consent screen. Then call `whoami`.

## Try the failure cases

On the dashboard's MCP page, **Break my tokens** issues deliberately bad tokens. With each one on, get a new token
and call a tool:

| Fault | What this server does |
|---|---|
| Expired | 401 `invalid_token` ("token expired") |
| Wrong audience | 401 `invalid_token` (`aud` check) |
| Bad signature | 401 `invalid_token` (key not in the JWKS) |
| Under-scoped | `whoami` works; `read_note` returns 403 `insufficient_scope` |
| Refresh revoked | The client's next refresh fails with `invalid_grant`; it should start a new login |

The server logs why it rejected each token.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DUMMYOAUTH_ISSUER` | (required) | Your project's MCP issuer, e.g. `https://dummyoauth.com/p/<slug>/emulate/mcp` |
| `MCP_RESOURCE` | `http://localhost:8787/mcp` | This server's URI. Must match the registered resource exactly. |
| `PORT` | `8787` | Listen port |
