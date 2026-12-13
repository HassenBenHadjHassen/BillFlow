export const MCP_SCOPE = "billflow.read";
export const MCP_WRITE_SCOPE = "billflow.write";
export const MCP_SCOPES = [MCP_SCOPE, MCP_WRITE_SCOPE];

export function validMcpScopes(scopes: string[]) {
  return scopes.includes(MCP_SCOPE) && scopes.every((scope) => MCP_SCOPES.includes(scope)) && new Set(scopes).size === scopes.length;
}
export const MCP_CLIENT_ID = "billflow-chatgpt";
export const MCP_AUTHORIZE_PATH = "/mcp/oauth/authorize";
export const MCP_TOKEN_PATH = "/mcp/oauth/token";
export const MCP_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
export const CHATGPT_CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";
export const NO_STORE = { "Cache-Control": "no-store" };

export function getMcpHttpConfig() {
  const publicUrl = process.env.BILLFLOW_MCP_BASE_URL;
  const clientSecret = process.env.BILLFLOW_MCP_CLIENT_SECRET;
  const ownerEmail = process.env.BILLFLOW_MCP_OWNER_EMAIL?.trim().toLowerCase();
  const sessionSecret = process.env.BETTER_AUTH_SECRET || process.env.AUTH_SECRET;
  if (!publicUrl || !clientSecret || !ownerEmail || !sessionSecret || sessionSecret.length < 32 ||
      sessionSecret.startsWith("change-this") || sessionSecret === "bf_sec_8f912a7d4300a4023c914b1820b41058ad9124be3f2a58" ||
      clientSecret === sessionSecret || !/^[A-Za-z0-9_-]{43,128}$/.test(clientSecret)) return null;

  try {
    const url = new URL(publicUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    const redirectUri = process.env.BILLFLOW_MCP_REDIRECT_URI || CHATGPT_CALLBACK;
    if (redirectUri !== CHATGPT_CALLBACK && !/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(redirectUri)) return null;
    return { origin: url.origin, resource: `${url.origin}/mcp`, clientSecret, ownerEmail, redirectUri };
  } catch {
    return null;
  }
}

export type McpHttpConfig = NonNullable<ReturnType<typeof getMcpHttpConfig>>;

export function unavailableMcp() {
  return new Response("BillFlow MCP is unavailable.", { status: 404, headers: NO_STORE });
}

export async function readMcpForm(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded" || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const form = new URLSearchParams(text + decoder.decode());
    return [...form.keys()].length === new Set(form.keys()).size ? form : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
