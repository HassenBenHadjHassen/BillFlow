import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import db from "@/lib/db";
import { getSession } from "@/lib/auth";
import { GET as issuerMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as resourceMetadata } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { POST as mcp } from "@/app/mcp/route";
import { GET as consent, POST as authorize } from "@/app/mcp/oauth/authorize/route";
import { POST as token } from "@/app/mcp/oauth/token/route";
import { CHATGPT_CALLBACK, MCP_CLIENT_ID, MCP_SCOPE } from "@/lib/mcp/http-config";

vi.mock("@/lib/auth", () => ({ getSession: vi.fn() }));

const origin = "https://billflow.example";
const resource = `${origin}/mcp`;
const secret = randomBytes(32).toString("hex");
const verifier = randomBytes(32).toString("base64url");
const email = `mcp-${randomBytes(8).toString("hex")}@example.invalid`;
let ownerId: string;

const query = new URLSearchParams({
  response_type: "code", client_id: MCP_CLIENT_ID, redirect_uri: CHATGPT_CALLBACK, resource, scope: MCP_SCOPE,
  state: "chatgpt-test-state", code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
});

function form(path: string, parameters: Record<string, string>, headers: HeadersInit = {}) {
  return new Request(origin + path, { method: "POST", headers, body: new URLSearchParams(parameters) });
}

function consentForm(decision = "approve", requestOrigin = origin) {
  return form("/mcp/oauth/authorize", { decision, query: query.toString() }, { Origin: requestOrigin });
}

function rpc(method: string, authorization?: string, params = {}) {
  return new Request(resource, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-11-25",
      ...(authorization && { Authorization: `Bearer ${authorization}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

beforeAll(async () => {
  vi.stubEnv("BILLFLOW_MCP_BASE_URL", origin);
  vi.stubEnv("BILLFLOW_MCP_OWNER_EMAIL", email);
  vi.stubEnv("BILLFLOW_MCP_CLIENT_SECRET", secret);
  vi.stubEnv("BILLFLOW_MCP_REDIRECT_URI", CHATGPT_CALLBACK);
  vi.stubEnv("BETTER_AUTH_SECRET", randomBytes(32).toString("hex"));
  const owner = await db.user.create({ data: { name: "OAuth test owner", email, passwordHash: "fixture" } });
  ownerId = owner.id;
});

afterAll(async () => {
  if (ownerId) {
    await db.verification.deleteMany({ where: { identifier: { startsWith: "billflow:mcp:" }, value: { contains: ownerId } } });
    await db.user.delete({ where: { id: ownerId } });
  }
  vi.unstubAllEnvs();
  await db.$disconnect();
});

it("advertises OAuth discovery without exposing MCP tools and enforces owner consent", async () => {
  const anonymous = await mcp(rpc("tools/list"));
  expect(anonymous.status).toBe(401);
  expect(anonymous.headers.get("WWW-Authenticate")).toContain(`${origin}/.well-known/oauth-protected-resource/mcp`);
  expect(await resourceMetadata().json()).toMatchObject({ resource, authorization_servers: [origin], scopes_supported: [MCP_SCOPE] });
  expect(await issuerMetadata().json()).toMatchObject({ issuer: origin, code_challenge_methods_supported: ["S256"] });

  vi.mocked(getSession).mockResolvedValue(null);
  const signIn = await consent(new Request(`${origin}/mcp/oauth/authorize?${query}`));
  expect(new URL(signIn.headers.get("Location")!).pathname).toBe("/login");
  vi.mocked(getSession).mockResolvedValue({ id: "another-user", email: "different@example.invalid", name: "Someone else" });
  expect((await authorize(consentForm())).status).toBe(403);
  vi.mocked(getSession).mockResolvedValue({ id: ownerId, email, name: "OAuth test owner" });
  const consentPage = await consent(new Request(`${origin}/mcp/oauth/authorize?${query}`));
  expect(consentPage.status).toBe(200);
  expect(consentPage.headers.get("Referrer-Policy")).toBe("same-origin");
  expect(consentPage.headers.get("Content-Security-Policy")?.split("; ")).toContain("form-action 'self' https://chatgpt.com");
  expect((await authorize(consentForm("approve", "https://unrelated.example"))).status).toBe(403);
  expect((await authorize(consentForm("approve", "null"))).status).toBe(403);
  const denied = new URL((await authorize(consentForm("deny"))).headers.get("Location")!);
  expect(denied.searchParams.get("iss")).toBe(origin);
  expect(denied.searchParams.get("error")).toBe("access_denied");
});

it("exchanges a PKCE code once, authenticates Streamable HTTP, and rotates refresh tokens", async () => {
  vi.mocked(getSession).mockResolvedValue({ id: ownerId, email, name: "OAuth test owner" });
  const approval = await authorize(consentForm());
  expect(approval.status).toBe(303);
  const callback = new URL(approval.headers.get("Location")!);
  expect(callback.searchParams.get("iss")).toBe(origin);
  expect(callback.searchParams.get("state")).toBe(query.get("state"));
  const code = callback.searchParams.get("code")!;
  expect(code).toBeTruthy();

  const codeForm = {
    grant_type: "authorization_code", client_id: MCP_CLIENT_ID, client_secret: secret, code,
    redirect_uri: CHATGPT_CALLBACK, code_verifier: verifier, resource,
  };
  expect((await token(form("/mcp/oauth/token", { ...codeForm, client_secret: "" }))).status).toBeGreaterThanOrEqual(400);
  expect((await token(form("/mcp/oauth/token", { ...codeForm, resource: `${origin}/other` }))).status).toBe(400);
  const exchange = await token(form("/mcp/oauth/token", codeForm));
  const issued = await exchange.json();
  expect(exchange.status, issued.error).toBe(200);
  expect(issued).toMatchObject({ access_token: expect.any(String), refresh_token: expect.any(String), scope: MCP_SCOPE });
  expect((await token(form("/mcp/oauth/token", codeForm))).status).toBeGreaterThanOrEqual(400);

  expect((await mcp(rpc("initialize", issued.access_token, {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test client", version: "1.0.0" },
  }))).status).toBe(200);
  const list = await mcp(rpc("tools/list", issued.access_token));
  expect(list.status).toBe(200);
  const { result } = await list.json();
  expect(result.tools).toHaveLength(3);
  expect(result.tools[0]._meta.securitySchemes).toEqual([{ type: "oauth2", scopes: [MCP_SCOPE] }]);

  const refresh = { grant_type: "refresh_token", refresh_token: issued.refresh_token, resource };
  const credentials = { Authorization: `Basic ${Buffer.from(`${MCP_CLIENT_ID}:${secret}`).toString("base64")}` };
  expect((await token(form("/mcp/oauth/token", refresh, credentials))).status).toBe(200);
  expect((await token(form("/mcp/oauth/token", refresh, credentials))).status).toBeGreaterThanOrEqual(400);

  vi.stubEnv("BILLFLOW_MCP_CLIENT_SECRET", randomBytes(32).toString("hex"));
  expect((await mcp(rpc("tools/list", issued.access_token))).status).toBe(401);
});
