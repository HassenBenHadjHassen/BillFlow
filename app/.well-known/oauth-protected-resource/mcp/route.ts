import { getMcpHttpConfig, MCP_SCOPES, NO_STORE, unavailableMcp } from "@/lib/mcp/http-config";

export const dynamic = "force-dynamic";

export function GET() {
  const config = getMcpHttpConfig();
  return config ? Response.json({
    resource: config.resource,
    resource_name: "BillFlow",
    authorization_servers: [config.origin],
    scopes_supported: MCP_SCOPES,
    bearer_methods_supported: ["header"],
  }, { headers: NO_STORE }) : unavailableMcp();
}
