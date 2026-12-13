import { getMcpHttpConfig, MCP_AUTHORIZE_PATH, MCP_SCOPES, MCP_TOKEN_PATH, NO_STORE, unavailableMcp } from "@/lib/mcp/http-config";

export const dynamic = "force-dynamic";

export function GET() {
  const config = getMcpHttpConfig();
  return config ? Response.json({
    issuer: config.origin,
    authorization_endpoint: config.origin + MCP_AUTHORIZE_PATH,
    token_endpoint: config.origin + MCP_TOKEN_PATH,
    authorization_response_iss_parameter_supported: true,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    scopes_supported: MCP_SCOPES,
    code_challenge_methods_supported: ["S256"],
  }, { headers: NO_STORE }) : unavailableMcp();
}
