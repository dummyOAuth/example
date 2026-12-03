/**
 * A protected MCP server that accepts access tokens from dummyoauth's mock MCP authorization server.
 *
 * - Serves Protected Resource Metadata (RFC 9728) so MCP clients can discover the authorization server.
 * - Answers unauthenticated requests with 401 + WWW-Authenticate (resource_metadata=...).
 * - Validates JWT access tokens: signature (JWKS), iss, aud (this server's URI), exp, typ at+jwt.
 * - Returns 403 insufficient_scope when a tool needs a scope the token lacks, so clients can step up.
 *
 * Development and test only.
 */
import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

// ---- Configuration -------------------------------------------------------------------------------------------

try {
  process.loadEnvFile(".env"); // Node ≥ 20.12; values already in the environment win
} catch {
  // no .env file: use the real environment
}

const ISSUER = process.env.DUMMYOAUTH_ISSUER?.replace(/\/$/, "");
if (!ISSUER) {
  console.error(
    "Set DUMMYOAUTH_ISSUER to your project's MCP issuer, e.g. https://dummyoauth.com/p/<slug>/emulate/mcp\n" +
      "(Dashboard → MCP resources → Issuer). See .env.example.",
  );
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 8787);
/** This server's canonical URI. Register exactly this under MCP resources: tokens are audience-bound to it. */
const RESOURCE = process.env.MCP_RESOURCE ?? `http://localhost:${PORT}/mcp`;
/** Every request needs this scope; `read_note` additionally needs NOTES_SCOPE. */
const BASE_SCOPE = "mcp:tools";
const NOTES_SCOPE = "mcp:resources";

const resourceUrl = new URL(RESOURCE);
const resourcePath = resourceUrl.pathname === "/" ? "" : resourceUrl.pathname;
/** RFC 9728 path-inserted location: /.well-known/oauth-protected-resource/mcp for http://host/mcp */
const PRM_PATH = `/.well-known/oauth-protected-resource${resourcePath}`;
const PRM_URL = `${resourceUrl.origin}${PRM_PATH}`;

// ---- Token validation ----------------------------------------------------------------------------------------

const jwks = createRemoteJWKSet(new URL(`${ISSUER}/jwks.json`));

const verifier = {
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: ISSUER,
        audience: RESOURCE, // rejects tokens minted for another server (never pass tokens through)
        typ: "at+jwt",
        algorithms: ["RS256"],
      });
      return {
        token,
        clientId: String(payload.client_id ?? ""),
        scopes: String(payload.scope ?? "").split(" ").filter(Boolean),
        expiresAt: payload.exp,
        resource: new URL(RESOURCE),
        extra: { sub: payload.sub, fault: payload.dummyoauth_fault },
      };
    } catch (e) {
      // Expired, bad signature (unknown kid), wrong aud/iss, malformed: all 401 invalid_token.
      const reason =
        e instanceof joseErrors.JWTExpired
          ? "token expired"
          : e instanceof joseErrors.JWKSNoMatchingKey || e instanceof joseErrors.JWSSignatureVerificationFailed
            ? "signature not valid for this issuer's JWKS"
            : e instanceof joseErrors.JWTClaimValidationFailed
              ? `claim "${e.claim}" failed validation`
              : "token could not be verified";
      console.log(`[auth] rejected token: ${reason}`);
      throw new InvalidTokenError(reason);
    }
  },
};

/**
 * No `requiredScopes` here on purpose: the SDK middleware would put `scope="mcp:tools"` in the 401, and clients request
 * exactly that, so they would never hold `mcp:resources`. Without it, clients request the PRM's `scopes_supported`.
 * (MCP SDK clients up to at least 1.32 answer a later 403 by refreshing, and a refresh cannot add scopes that were
 * never granted, so asking for everything up front is what makes step-up recoverable for them.)
 */
const requireAuth = requireBearerAuth({
  verifier,
  resourceMetadataUrl: PRM_URL,
  expectedResource: new URL(RESOURCE),
});

/**
 * Scope checks at the HTTP layer, so the client gets a real 403 + WWW-Authenticate it can step up from.
 * Every request needs BASE_SCOPE; some tools need more.
 */
const TOOL_SCOPES: Record<string, string[]> = { read_note: [BASE_SCOPE, NOTES_SCOPE] };

function insufficientScope(res: Response, needed: string[], missing: string[], what: string) {
  console.log(`[auth] 403 insufficient_scope for ${what}: missing ${missing.join(" ")}`);
  res
    .status(403)
    .set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${needed.join(" ")}", resource_metadata="${PRM_URL}"`)
    .json({ error: "insufficient_scope", error_description: `Requires scope: ${missing.join(" ")}` });
}

function requireScopes(req: Request, res: Response, next: NextFunction) {
  const granted = req.auth?.scopes ?? [];
  if (!granted.includes(BASE_SCOPE)) {
    insufficientScope(res, [BASE_SCOPE], [BASE_SCOPE], "this server");
    return;
  }
  const messages = Array.isArray(req.body) ? req.body : [req.body];
  for (const msg of messages) {
    if (msg?.method !== "tools/call") continue;
    const needed = TOOL_SCOPES[String(msg.params?.name)] ?? [];
    const missing = needed.filter((s) => !granted.includes(s));
    if (missing.length > 0) {
      insufficientScope(res, needed, missing, String(msg.params?.name));
      return;
    }
  }
  next();
}

// ---- MCP server ------------------------------------------------------------------------------------------------

function buildMcpServer() {
  const server = new McpServer({ name: "dummyoauth-example-mcp-server", version: "1.0.0" });

  server.registerTool(
    "whoami",
    { description: "Returns the dummy user and scopes from the access token." },
    async (extra) => {
      const auth = extra.authInfo;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ sub: auth?.extra?.sub, client_id: auth?.clientId, scopes: auth?.scopes }, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    "read_note",
    {
      description: `Reads a note. Needs the ${NOTES_SCOPE} scope (try the Under-scoped fault to see step-up).`,
      inputSchema: { id: z.string().describe("Note id, e.g. 1") },
    },
    async ({ id }) => ({ content: [{ type: "text", text: `Note ${id}: hello from a protected MCP server.` }] }),
  );

  return server;
}

// ---- HTTP ------------------------------------------------------------------------------------------------------

const app = createMcpExpressApp();

// CORS so browser-based clients (MCP Inspector) can read the metadata and the WWW-Authenticate header.
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id");
  res.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  res.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});

app.get(PRM_PATH, (_req, res) => {
  res.json({
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: [BASE_SCOPE, NOTES_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "dummyoauth example MCP server",
  });
});

// Stateless Streamable HTTP: a fresh server + transport per request.
app.post(resourceUrl.pathname, requireAuth, requireScopes, async (req, res) => {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// Stateless mode has no server-initiated stream or sessions to delete.
app.get(resourceUrl.pathname, requireAuth, (_req, res) => res.status(405).set("Allow", "POST").end());
app.delete(resourceUrl.pathname, requireAuth, (_req, res) => res.status(405).set("Allow", "POST").end());

app.listen(PORT, () => {
  console.log(`MCP server:        ${RESOURCE}`);
  console.log(`Resource metadata: ${PRM_URL}`);
  console.log(`Issuer:            ${ISSUER}`);
});
