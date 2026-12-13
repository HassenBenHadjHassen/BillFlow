import OAuth2Server from "@node-oauth/oauth2-server";
import { getMcpHttpConfig, NO_STORE, readMcpForm, unavailableMcp } from "@/lib/mcp/http-config";
import { createMcpOAuth, oauthRequest } from "@/lib/mcp/oauth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const config = getMcpHttpConfig();
  if (!config) return unavailableMcp();

  const form = await readMcpForm(request);
  if (!form) return Response.json({ error: "invalid_request" }, { status: 400, headers: NO_STORE });
  const resource = form.get("resource");
  if (resource !== config.resource && (resource !== null || form.get("grant_type") !== "refresh_token")) {
    return Response.json({ error: "invalid_target" }, { status: 400, headers: NO_STORE });
  }

  const response = new OAuth2Server.Response();
  try {
    await createMcpOAuth(config, "token").token(oauthRequest(request, undefined, form), response);
    return Response.json(response.body, { status: response.status ?? 200, headers: { ...response.headers, ...NO_STORE } });
  } catch (error) {
    const status = response.status && response.status >= 400 ? response.status : 400;
    const code = error instanceof OAuth2Server.OAuthError && status < 500 ? error.name : "server_error";
    return Response.json({ error: code }, { status, headers: { ...response.headers, ...NO_STORE } });
  }
}
