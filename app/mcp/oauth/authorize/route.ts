import OAuth2Server from "@node-oauth/oauth2-server";
import { getSession } from "@/lib/auth";
import {
  getMcpHttpConfig, MCP_AUTHORIZE_PATH, MCP_CLIENT_ID, MCP_WRITE_SCOPE, NO_STORE, readMcpForm, unavailableMcp, validMcpScopes, type McpHttpConfig,
} from "@/lib/mcp/http-config";
import { createMcpOAuth, findMcpOwner, oauthRequest } from "@/lib/mcp/oauth";

export const runtime = "nodejs";

function authorizationQuery(query: URLSearchParams, config: McpHttpConfig) {
  const keys = [...query.keys()];
  const scope = query.get("scope");
  return query.toString().length <= 4096 && keys.length === new Set(keys).size &&
    query.get("client_id") === MCP_CLIENT_ID && query.get("redirect_uri") === config.redirectUri &&
    query.get("resource") === config.resource && query.get("response_type") === "code" && Boolean(query.get("state")) &&
    query.get("code_challenge_method") === "S256" && /^[A-Za-z0-9_-]{43}$/.test(query.get("code_challenge") ?? "") &&
    (scope === null || validMcpScopes(scope.split(" ")));
}

function failure(message: string, status = 400) {
  return new Response(message, { status, headers: NO_STORE });
}

function consentPage(query: URLSearchParams, callbackOrigin: string) {
  // URLSearchParams encodes quotes and tags. Escape its parameter separators for HTML.
  const value = query.toString().replaceAll("&", "&amp;");
  const canWrite = query.get("scope")?.split(" ").includes(MCP_WRITE_SCOPE);
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ChatGPT to BillFlow</title>
<style>body{font:1rem/1.55 system-ui,sans-serif;background:#f3f5f7;color:#172033;padding:2rem}main{max-width:31rem;margin:10vh auto;background:white;border:1px solid #dfe4eb;border-radius:1rem;padding:2rem}h1{font-size:1.55rem;line-height:1.25}form{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.75rem}button{font:inherit;padding:.6rem 1rem;border-radius:.5rem;border:1px solid #445269;background:white;color:#172033;cursor:pointer}button[value=approve]{background:#172033;color:white}</style>
</head><body><main><h1>Connect ChatGPT to BillFlow</h1>
<p>Allow ChatGPT to read your contracts, invoices, payment totals, and tax documents. ChatGPT will receive the records and document text it requests.</p>
${canWrite ? "<p>This connection can also create draft invoices and quotes, edit draft invoices, register clients and payments, store uploaded documents, and email invoices to clients.</p>" : ""}
<form method="post" action="${MCP_AUTHORIZE_PATH}">
<input type="hidden" name="query" value="${value}">
<button name="decision" value="approve">${canWrite ? "Allow read and write access" : "Allow read access"}</button><button name="decision" value="deny">Cancel</button>
</form></main></body></html>`, {
    headers: {
      ...NO_STORE,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`,
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function GET(request: Request) {
  const config = getMcpHttpConfig();
  if (!config) return unavailableMcp();
  const query = new URL(request.url).searchParams;
  if (!authorizationQuery(query, config)) return failure("Invalid BillFlow authorization request.");

  const session = await getSession();
  if (!session) {
    const login = new URL("/login", config.origin);
    login.searchParams.set("next", `${MCP_AUTHORIZE_PATH}?${query}`);
    return new Response(null, { status: 303, headers: { ...NO_STORE, Location: login.href } });
  }
  const owner = await findMcpOwner(config);
  if (owner?.id !== session.id) return failure("Sign in with the BillFlow account authorized for this connection.", 403);
  return consentPage(query, new URL(config.redirectUri).origin);
}

export async function POST(request: Request) {
  const config = getMcpHttpConfig();
  if (!config) return unavailableMcp();
  if (request.headers.get("origin") !== config.origin) return failure("The consent form must be submitted from BillFlow.", 403);
  const form = await readMcpForm(request);
  const query = new URLSearchParams(form?.get("query") ?? "");
  const decision = form?.get("decision");
  if (!authorizationQuery(query, config) || (decision !== "approve" && decision !== "deny")) return failure("Invalid BillFlow authorization request.");

  const session = await getSession();
  const owner = session && await findMcpOwner(config);
  if (!session || !owner || owner.id !== session.id) return failure("Sign in with the BillFlow account authorized for this connection.", 403);

  const oauth = createMcpOAuth(config, "authorize");
  const response = new OAuth2Server.Response();
  query.delete("allowed");
  try {
    await oauth.authorize(oauthRequest(request, query, new URLSearchParams({ allowed: String(decision === "approve") })), response, {
      authenticateHandler: { handle: () => owner },
    });
  } catch (error) {
    if (!(error instanceof OAuth2Server.OAuthError)) return failure("BillFlow could not complete the authorization request.", 500);
  }

  const callback: string | undefined = response.get("location");
  if (!callback) return failure("BillFlow could not complete the authorization request.");
  const location = new URL(callback);
  location.searchParams.set("iss", config.origin);
  return new Response(null, { status: 303, headers: { ...NO_STORE, Location: location.href } });
}
