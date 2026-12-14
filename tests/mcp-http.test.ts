import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import db from "@/lib/db";
import { getSession } from "@/lib/auth";
import { GET as issuerMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as resourceMetadata } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { POST as mcp } from "@/app/mcp/route";
import { GET as consent, POST as authorize } from "@/app/mcp/oauth/authorize/route";
import { POST as token } from "@/app/mcp/oauth/token/route";
import { CHATGPT_CALLBACK, MCP_CLIENT_ID, MCP_SCOPE, MCP_SCOPES, MCP_WRITE_SCOPE } from "@/lib/mcp/http-config";
import { operationId } from "@/lib/mcp/mutations";
import { StorageService } from "@/services/storage.service";

vi.mock("@/lib/auth", () => ({ getSession: vi.fn() }));
const { smtp } = vi.hoisted(() => ({ smtp: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/invoice-mail.service", () => ({ getInvoiceMailer: () => smtp }));

const origin = "https://billflow.example";
const resource = `${origin}/mcp`;
const secret = randomBytes(32).toString("hex");
const verifier = randomBytes(32).toString("base64url");
const email = `mcp-${randomBytes(8).toString("hex")}@example.invalid`;
let ownerId: string;
afterEach(() => vi.useRealTimers());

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
  expect(await resourceMetadata().json()).toMatchObject({ resource, authorization_servers: [origin], scopes_supported: MCP_SCOPES });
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
  expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    "search", "fetch", "billflow_collections", "list_clients", "get_financial_summary", "check_invoice_compliance",
    "list_invoice_issuers", "get_invoice_audit", "preview_invoice_correction", "get_invoice_correction_history",
    "create_client", "create_invoice", "update_invoice", "regenerate_draft_invoice_pdf", "issue_invoice",
    "create_replacement_invoice", "create_credit_note", "create_quote", "record_payment", "send_invoice", "upload_document",
  ]);
  expect(result.tools[0]._meta.securitySchemes).toEqual([{ type: "oauth2", scopes: [MCP_SCOPE] }]);
  const confirmations = new Set([
    "create_invoice", "update_invoice", "regenerate_draft_invoice_pdf", "issue_invoice",
    "create_replacement_invoice", "create_credit_note", "send_invoice",
  ]);
  const writes = result.tools.filter((tool: { annotations: { readOnlyHint: boolean } }) => !tool.annotations.readOnlyHint);
  expect(writes).toHaveLength(11);
  for (const { name, inputSchema, _meta } of writes) {
    expect(_meta.securitySchemes).toEqual([{ type: "oauth2", scopes: [MCP_SCOPE, MCP_WRITE_SCOPE] }]);
    expect(inputSchema.additionalProperties, name).toBe(false);
    if (confirmations.has(name)) {
      expect(inputSchema.properties.confirmed, name).toMatchObject({ type: "boolean", const: true });
      expect(inputSchema.required, name).toContain("confirmed");
    } else {
      expect(inputSchema.properties, name).not.toHaveProperty("confirmed");
    }
  }
  const creation = writes.find(({ name }: { name: string }) => name === "create_invoice").inputSchema;
  expect(creation.required).not.toContain("dueDate");
  expect(creation.required).not.toContain("currency");
  expect(creation.properties).toHaveProperty("paymentMethod");
  const blocked = await mcp(rpc("tools/call", issued.access_token, { name: "create_client", arguments: {
    requestId: "readonly-scope", companyName: "Read-only client", email: "readonly@example.invalid",
  } }));
  expect((await blocked.json()).result).toMatchObject({ isError: true, _meta: {
    "mcp/www_authenticate": [expect.stringContaining("insufficient_scope")],
  } });
  const correction = await mcp(rpc("tools/call", issued.access_token, { name: "create_credit_note", arguments: {
    requestId: "readonly-credit", approvalId: "test-approval", confirmed: true,
  } }));
  expect((await correction.json()).result).toMatchObject({ isError: true, _meta: {
    "mcp/www_authenticate": [expect.stringContaining("insufficient_scope")],
  } });

  const refresh = { grant_type: "refresh_token", refresh_token: issued.refresh_token, resource };
  const credentials = { Authorization: `Basic ${Buffer.from(`${MCP_CLIENT_ID}:${secret}`).toString("base64")}` };
  expect((await token(form("/mcp/oauth/token", refresh, credentials))).status).toBe(200);
  expect((await token(form("/mcp/oauth/token", refresh, credentials))).status).toBeGreaterThanOrEqual(400);

  vi.stubEnv("BILLFLOW_MCP_CLIENT_SECRET", randomBytes(32).toString("hex"));
  expect((await mcp(rpc("tools/list", issued.access_token))).status).toBe(401);
  vi.stubEnv("BILLFLOW_MCP_CLIENT_SECRET", secret);
});

it("creates records with write consent, replays writes safely, and reads the resulting balances and quote", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  const writeQuery = new URLSearchParams(query);
  writeQuery.set("scope", `${MCP_SCOPE} ${MCP_WRITE_SCOPE}`);
  vi.mocked(getSession).mockResolvedValue({ id: ownerId, email, name: "OAuth test owner" });
  const page = await consent(new Request(`${origin}/mcp/oauth/authorize?${writeQuery}`));
  expect(await page.text()).toContain("Allow read and write access");
  const approval = await authorize(form("/mcp/oauth/authorize", { decision: "approve", query: writeQuery.toString() }, { Origin: origin }));
  expect(approval.status).toBe(303);
  const code = new URL(approval.headers.get("Location")!).searchParams.get("code")!;
  const exchange = await token(form("/mcp/oauth/token", {
    grant_type: "authorization_code", client_id: MCP_CLIENT_ID, client_secret: secret, code, redirect_uri: CHATGPT_CALLBACK,
    code_verifier: verifier, resource,
  }));
  expect(exchange.status).toBe(200);
  const issued = await exchange.json();
  expect(issued.scope).toBe(`${MCP_SCOPE} ${MCP_WRITE_SCOPE}`);

  async function call(name: string, args: Record<string, unknown>, expectError = false) {
    const response = await mcp(rpc("tools/call", issued.access_token, { name, arguments: args }));
    expect(response.status).toBe(200);
    const { result } = await response.json();
    if (expectError) {
      expect(result.isError).toBe(true);
      return result.content[0];
    }
    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    return result.structuredContent;
  }

  const suffix = randomBytes(6).toString("hex");
  const billingEmail = `billing-${suffix}@example.invalid`;
  const request = (tool: string) => `workflow-${suffix}-${tool}`;
  const client = await call("create_client", { requestId: request("create_client"), companyName: `MCP Client ${suffix}`, email: billingEmail,
    customerType: "Business", address: "1 rue de l’exemple", postalCode: "75001", city: "Paris" });
  const issuer = await db.invoiceIssuer.create({ data: {
    legalName: "Example test issuer", legalForm: "EI", companyName: "Example test issuer", country: "France", businessSize: "Micro",
    address: "1 rue du test", postalCode: "75001", city: "Paris", siren: "732829320", siret: "73282932000074",
    earlyDiscount: "néant", paymentMethod: "BankTransfer", sequencePrefix: `MCP-${suffix.toUpperCase()}`, cutoverApprovedAt: new Date("2026-12-15"),
  } });
  const operations = ["create_client", "create_invoice", "update_invoice", "issue_invoice", "create_quote", "upload_document", "record_payment"];
  let invoiceId: string | undefined;
  try {
    const clients = await call("list_clients", { query: suffix });
    expect(clients.clients).toMatchObject([{ id: client.id, email: billingEmail }]);

    const items = [{ description: "Design services", quantity: 2, unitPrice: 125 }];
    const input = { requestId: request("create_invoice"), clientId: client.id, issuerId: issuer.id, issueDate: "2026-12-15",
      dueDate: "2026-12-22", serviceDate: "2026-12-14", currency: "XTS", purchaseOrderRequired: false,
      vatTreatment: "Franchise", operationType: "Services", confirmed: true, items };
    const invoice = await call("create_invoice", input);
    invoiceId = invoice.id;
    expect(invoice).toMatchObject({ status: "Draft", total: 250 });
    expect(await call("create_invoice", input)).toEqual(invoice);
    expect(await call("create_invoice", { ...input, currency: "USD" }, true)).toMatchObject({ text: expect.stringContaining("different details") });

    expect(await call("update_invoice", { requestId: request("update_invoice"), invoiceId, confirmed: true, changes: {
      items: [...items, { description: "Review", quantity: 1, unitPrice: 50 }],
    } })).toMatchObject({ id: invoiceId, status: "Draft", total: 300 });
    expect(await db.document.count({ where: { invoiceId, type: "Invoice", isArchived: false } })).toBe(1);

    const quote = await call("create_quote", { requestId: request("create_quote"), clientId: client.id,
      issueDate: "2032-05-01", validUntil: "2032-06-01", currency: "EUR", items });
    expect(quote).toMatchObject({ quoteNumber: expect.stringMatching(/^DEVIS-/), total: 250 });
    expect(await call("fetch", { id: quote.id })).toMatchObject({ text: expect.stringMatching(/DEVIS[\s\S]*Valable/) });

    const file = { download_url: "https://files.oaiusercontent.com/test?sig=fixture", file_id: `file-${suffix}`, mime_type: "text/plain", file_name: "receipt.txt" };
    const fetch = vi.fn().mockResolvedValue(new Response("Administrative document fixture"));
    vi.stubGlobal("fetch", fetch);
    try {
      const upload = { requestId: request("upload_document"), type: "Receipt", clientId: client.id, invoiceId, file };
      expect(await call("upload_document", { ...upload, file: { ...file, download_url: "https://example.invalid/file" } }, true))
        .toMatchObject({ text: expect.stringContaining("Attach a file") });
      const document = await call("upload_document", upload);
      expect(document).toMatchObject({ name: "receipt.txt", type: "Receipt" });
      expect(await call("upload_document", { ...upload, file: { ...file, download_url: `${file.download_url}2` } })).toEqual(document);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }

    expect(await call("send_invoice", { invoiceId, recipientEmail: billingEmail, confirmed: true }, true)).toMatchObject({ text: expect.stringContaining("Issue the draft") });
    expect(smtp).not.toHaveBeenCalled();
    const issuance = { invoiceId, requestId: request("issue_invoice"), confirmed: true };
    const issue = await call("issue_invoice", issuance);
    expect(issue).toMatchObject({ status: "Issued" });
    expect(await call("issue_invoice", issuance)).toEqual(issue);
    expect(await call("send_invoice", { invoiceId, recipientEmail: "unrelated@example.invalid", confirmed: true }, true)).toMatchObject({ text: expect.stringContaining("must match") });
    const delivery = await call("send_invoice", { invoiceId, recipientEmail: billingEmail, confirmed: true });
    expect(delivery).toMatchObject({ status: "Sent", recipient: billingEmail });
    expect(await call("send_invoice", { invoiceId, recipientEmail: billingEmail, confirmed: true })).toEqual(delivery);
    expect(smtp).toHaveBeenCalledTimes(1);
    expect(smtp.mock.calls[0][0].pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(await call("update_invoice", { requestId: request("late-update"), invoiceId, confirmed: true, changes: { notes: "Changed" } }, true))
      .toMatchObject({ text: expect.stringContaining("has been emailed") });

    const payment = { requestId: request("record_payment"), invoiceId, amount: 100, currency: "XTS", paymentDate: "2026-12-18", paymentMethod: "BankTransfer" };
    const paid = await call("record_payment", payment);
    expect(paid).toMatchObject({ amount: 100, remainingBalance: 200 });
    expect(await call("record_payment", payment)).toEqual(paid);
    expect(await call("record_payment", { ...payment, requestId: request("overpayment"), amount: 250 }, true)).toMatchObject({ text: expect.stringContaining("remaining balance") });
    const summary = await call("get_financial_summary", { startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(summary.totals).toContainEqual({ currency: "XTS", invoiced: 300, collected: 100, outstanding: 200, overdue: 200, invoiceCount: 1, paymentCount: 1 });
  } finally {
    const documents = await db.document.findMany({ where: { clientId: client.id }, select: { storagePath: true } });
    await Promise.all(documents.map(({ storagePath }) => StorageService.deleteFile(storagePath)));
    await db.document.deleteMany({ where: { clientId: client.id } });
    if (invoiceId) {
      await db.payment.deleteMany({ where: { invoiceId } });
      await db.invoice.delete({ where: { id: invoiceId } });
    }
    await db.client.delete({ where: { id: client.id } });
    await db.invoiceIssuer.delete({ where: { id: issuer.id } });
    const operationIds = operations.map((tool) => operationId(tool, request(tool)));
    if (invoiceId) operationIds.push(operationId("send_invoice", invoiceId));
    await db.mcpOperation.deleteMany({ where: { id: { in: operationIds } } });
  }
}, 25_000);
