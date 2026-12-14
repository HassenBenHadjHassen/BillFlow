import OAuth2Server from "@node-oauth/oauth2-server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getMcpHttpConfig, MCP_RESOURCE_METADATA_PATH, MCP_SCOPE, NO_STORE, unavailableMcp, type McpHttpConfig } from "@/lib/mcp/http-config";
import { createMcpOAuth, oauthRequest } from "@/lib/mcp/oauth";
import { createBillFlowMcp } from "@/lib/mcp/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function challenge(config: McpHttpConfig, invalidToken = false) {
  const parameters = [`resource_metadata="${config.origin + MCP_RESOURCE_METADATA_PATH}"`, `scope="${MCP_SCOPE}"`];
  if (invalidToken) parameters.push('error="invalid_token"');
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Authorization required" } }, {
    status: 401,
    headers: { ...NO_STORE, "WWW-Authenticate": `Bearer ${parameters.join(", ")}` },
  });
}

async function handleMcp(request: Request) {
  const config = getMcpHttpConfig();
  if (!config) return unavailableMcp();
  const origin = request.headers.get("origin");
  if (origin && origin !== config.origin && origin !== "https://chatgpt.com") {
    return new Response("Origin is not allowed.", { status: 403, headers: NO_STORE });
  }
  const authorization = request.headers.get("authorization");
  if (!authorization) return challenge(config);
  if (!/^Bearer [A-Za-z0-9_-]{32,128}$/i.test(authorization)) return challenge(config, true);

  let token: OAuth2Server.Token;
  try {
    token = await createMcpOAuth(config, "resource").authenticate(oauthRequest(request), new OAuth2Server.Response(), { scope: [MCP_SCOPE] });
  } catch (error) {
    if (error instanceof OAuth2Server.OAuthError && error.code < 500) return challenge(config, true);
    return new Response("BillFlow MCP is temporarily unavailable.", { status: 503, headers: NO_STORE });
  }

  const server = createBillFlowMcp(new URL(config.origin), [MCP_SCOPE]);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 64 * 1024 });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { authInfo: {
      token: token.accessToken, clientId: token.client.id, scopes: token.scope ?? [], resource: new URL(config.resource),
      extra: { ownerId: token.user.id },
    } });
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", NO_STORE["Cache-Control"]);
    return new Response(response.body, { status: response.status, headers });
  } finally {
    await server.close();
  }
}

export { handleMcp as GET, handleMcp as POST, handleMcp as DELETE };
