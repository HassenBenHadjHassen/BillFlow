import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import db from "@/lib/db";
import { getSession } from "@/lib/auth";
import { GET as issuerMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as resourceMetadata } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { POST as mcp } from "@/app/mcp/route";
import { GET as consent, POST as authorize } from "@/app/mcp/oauth/authorize/route";
import { POST as token } from "@/app/mcp/oauth/token/route";
import { CHATGPT_CALLBACK, MCP_CLIENT_ID, MCP_SCOPE, MCP_SCOPES, MCP_WRITE_SCOPE } from "@/lib/mcp/http-config";
import { operationId } from "@/lib/mcp/mutations";
import { validSiren, validSiret } from "@/lib/invoice-compliance";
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
    await db.configurationAudit.deleteMany({ where: { actorId: ownerId } });
    await db.verification.deleteMany({ where: { identifier: { startsWith: "billflow:mcp:" }, value: { contains: ownerId } } });
    await db.user.delete({ where: { id: ownerId } });
  }
  vi.unstubAllEnvs();
  await db.$disconnect();
});

it("previews and audits configuration changes, applies defaults, and preserves issued records", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  const permissions = new URLSearchParams(query);
  permissions.set("scope", `${MCP_SCOPE} ${MCP_WRITE_SCOPE}`);
  vi.mocked(getSession).mockResolvedValue({ id: ownerId, email, name: "OAuth test owner" });
  const approval = await authorize(form("/mcp/oauth/authorize", { decision: "approve", query: permissions.toString() }, { Origin: origin }));
  const code = new URL(approval.headers.get("Location")!).searchParams.get("code")!;
  const exchange = await token(form("/mcp/oauth/token", { grant_type: "authorization_code", client_id: MCP_CLIENT_ID,
    client_secret: secret, code, redirect_uri: CHATGPT_CALLBACK, code_verifier: verifier, resource }));
  expect(exchange.status).toBe(200);
  const { access_token: access } = await exchange.json();
  async function call(name: string, args: Record<string, unknown> = {}, error?: RegExp) {
    const response = await mcp(rpc("tools/call", access, { name, arguments: args }));
    expect(response.status).toBe(200);
    const { result } = await response.json();
    if (error) {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(error);
      return;
    }
    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    return result.structuredContent;
  }
  const suffix = randomBytes(4).toString("hex");
  const evidence = "Verified signed synthetic terms and official fixture source.";
  const preview = (action: string, args: Record<string, unknown>) => call("check_configuration_readiness", { proposal: { action, ...args } });
  const request = (name: string) => `configuration-${suffix}-${name}`;
  const approve = async (action: string, args: Record<string, unknown>, requestName = action) => {
    const { previewToken } = await preview(action, args);
    return call(action, { ...args, previewToken, confirmed: true, requestId: request(requestName) });
  };
  const identifier = (base: string, validate: (value: string) => boolean) =>
    Array.from({ length: 10 }, (_, digit) => base + digit).find(validate)!;
  const siren = identifier(String(parseInt(suffix, 16)).slice(-8).padStart(8, "1"), validSiren);
  const siret = identifier(siren + "0001", validSiret);
  const profile = { legalName: `Config example ${suffix}`, legalForm: "EI", country: "France", city: "Paris", postalCode: "75001",
    address: "1 rue du test", siren, siret, sequencePrefix: `CFG-${suffix.toUpperCase()}`, defaultCurrency: "EUR", defaultVatTreatment: "Franchise",
    businessSize: "Micro", paymentMethod: "BankTransfer", earlyDiscount: "néant", iban: "FR0012345678900012345678901", bic: "TESTFRPP" };
  const previousSettings = await db.companySettings.findFirst({ orderBy: { id: "asc" } });
  const settings = previousSettings ?? await db.companySettings.create({ data: {} });
  onTestFinished(async () => {
    if (previousSettings) await db.companySettings.update({ where: { id: settings.id }, data: { defaultIssuerId: settings.defaultIssuerId } });
    else await db.companySettings.delete({ where: { id: settings.id } });
  });
  const create = { profile, setAsFrenchDefault: true, evidence };
  const proposed = await preview("create_invoice_issuer", create);
  expect(JSON.stringify(proposed)).not.toContain(profile.iban);
  expect(proposed.changes).toContainEqual({ field: "iban", before: null, after: "Ending in 8901" });
  expect(await db.invoiceIssuer.findUnique({ where: { siren } })).toBeNull();
  const createWrite = { ...create, previewToken: proposed.previewToken, requestId: request("issuer"), confirmed: true };
  await call("create_invoice_issuer", { ...createWrite, confirmed: false }, /confirmed|true/i);
  await call("create_invoice_issuer", { ...createWrite, profile: { ...profile, bic: "CHANGED1" } }, /review a new preview/i);
  const { id: issuerId } = await call("create_invoice_issuer", createWrite);
  expect(await call("create_invoice_issuer", createWrite)).toMatchObject({ id: issuerId });
  expect(await db.configurationAudit.count({ where: { actorId: ownerId, entityId: issuerId, operation: "create_invoice_issuer" } })).toBe(1);
  const summary = await call("get_invoice_issuer", { issuerId });
  expect(summary.issuer).toMatchObject({ id: issuerId, siren, siret, isDefault: true, banking: { ibanEnding: "8901" } });
  expect(JSON.stringify(summary)).not.toContain(profile.iban);
  expect((await call("get_invoice_issuer", { issuerId, includeBanking: true })).issuer.banking).toMatchObject({ iban: profile.iban });

  const issuerUpdate = { issuerId, changes: { phone: "+33 6 01 02 03 04" }, evidence };
  const stale = await preview("update_invoice_issuer", issuerUpdate);
  await approve("update_invoice_issuer", { issuerId, changes: { email: `${suffix}@example.invalid` }, evidence }, "contact");
  await call("update_invoice_issuer", { ...issuerUpdate, previewToken: stale.previewToken, requestId: request("stale"), confirmed: true }, /review a new preview/i);
  await call("check_configuration_readiness", { proposal: { action: "update_invoice_issuer", issuerId, changes: { country: "GB" }, evidence } }, /keep the issuer/i);

  const client = await db.client.create({ data: { companyName: `Config client ${suffix}`, email: `client-${suffix}@example.invalid`,
    address: "2 rue du test", city: "Paris", postalCode: "75002", country: "France" } });
  const contract = await db.contract.create({ data: { clientId: client.id, contractNumber: `CFG-${suffix}`, title: "Support agreement",
    amount: 500, startDate: new Date("2026-12-01") } });
  const schema = await call("get_configuration_schema", { action: "set_billing_preferences" });
  expect(schema).toMatchObject({ inheritance: ["invoice", "contract", "client", "issuer", "application"],
    permissions: { mutations: MCP_WRITE_SCOPE, ownerConfirmation: true } });
  expect(schema.schema.properties.scope.anyOf).toHaveLength(4);
  const proposals = [
    { action: "update_application_settings", changes: { defaultPaymentTerms: 21, defaultCurrency: "USD" } },
    { action: "set_billing_preferences", scope: { level: "client", id: client.id, changes: { paymentTerms: 12, currency: "GBP" } } },
    { action: "set_billing_preferences", scope: { level: "issuer", id: issuerId, changes: { pdfTheme: "Green", paymentTerms: 9 } } },
    { action: "update_client", clientId: client.id, changes: { contactName: "Fixture Billing Contact" }, evidence },
  ];
  const batch = await call("preview_configuration_changes", { proposals });
  expect(batch.changes).toHaveLength(4);
  expect((await call("get_application_settings")).settings.defaultCurrency).toBe("EUR");
  const bulkWrite = { proposals, previewToken: batch.previewToken, confirmed: true, requestId: request("bulk") };
  await call("apply_configuration_changes", { ...bulkWrite, confirmed: false }, /confirmed|true/i);
  await call("apply_configuration_changes", { ...bulkWrite, proposals: [...proposals].reverse() }, /review a new preview/i);
  const applied = await call("apply_configuration_changes", bulkWrite);
  expect(applied.changes).toHaveLength(4);
  expect(await call("apply_configuration_changes", bulkWrite)).toEqual(applied);
  expect((await call("get_effective_configuration", { clientId: client.id })).values).toMatchObject({
    paymentTerms: { value: 12, source: "client" }, currency: { value: "GBP", source: "client" }, pdfTheme: { value: "Green", source: "issuer" },
  });
  expect((await call("get_application_settings")).settings).toMatchObject({ defaultCurrency: "USD", defaultPaymentTerms: 21 });
  const history = await call("get_configuration_history", { entityId: client.id });
  expect(history.history.filter(({ operation }: { operation: string }) => operation === "set_billing_preferences")).toHaveLength(1);
  const alternate = await db.invoiceIssuer.create({ data: { legalName: "Unassigned fixture", legalForm: "EI",
    companyName: "Unassigned fixture", country: "France", sequencePrefix: `ALT-${suffix.toUpperCase()}` } });
  const dependent = [
    { action: "set_billing_preferences", scope: { level: "client", id: client.id, changes: { issuerId: alternate.id } } },
    { action: "archive_invoice_issuer", issuerId: alternate.id, evidence },
  ];
  const dependentPreview = await call("preview_configuration_changes", { proposals: dependent });
  await call("apply_configuration_changes", { proposals: dependent, previewToken: dependentPreview.previewToken, confirmed: true,
    requestId: request("rolled-back") }, /resolve the issuer/i);
  expect((await call("get_client", { clientId: client.id })).client.billingPreferences).toEqual({ paymentTerms: 12, currency: "GBP" });
  expect(await db.invoiceIssuer.findUniqueOrThrow({ where: { id: alternate.id } })).toMatchObject({ isArchived: false });
  await approve("update_client", { clientId: client.id, changes: { customerType: "Business", purchaseOrderRequired: true,
    phone: "06 15 56 15 21" }, evidence });
  expect((await call("get_client", { clientId: client.id })).client).toMatchObject({ email: client.email,
    customerType: "Business", purchaseOrderRequired: true, phone: "+33 6 15 56 15 21" });
  await call("check_configuration_readiness", { proposal: { action: "update_contract_invoice_terms", contractId: contract.id,
    changes: { issuerId }, evidence } }, /RequiresReview/);
  await approve("update_contract_invoice_terms", { contractId: contract.id, changes: { issuerId, paymentTerms: 7, purchaseOrder: "PO-FIXTURE",
    paymentMethod: "DirectDebit", latePenaltyBasis: "StatutoryDefault", recurringInvoiceTerms: {
      frequency: "Monthly", effectiveFrom: "2026-12-01", amount: 1000, installments: [{ offsetDays: 0, amount: 500 }, { offsetDays: 14, amount: 500 }],
      billingMode: "Completed", allowPaymentRequests: true, requireServiceApproval: true, allowAdditionalCharges: true, contractEvidence: evidence,
    } }, evidence });
  expect((await call("get_contract_invoice_terms", { contractId: contract.id })).contract).toMatchObject({ issuerId, paymentTerms: 7,
    purchaseOrder: "PO-FIXTURE", client: { purchaseOrderRequired: true }, issuer: { defaultVatTreatment: "Franchise" } });
  expect((await call("check_configuration_readiness")).defaultIssuerId).toBe(issuerId);

  const rates = { startsOn: "2038-07-01", ecbRate: 2, legalRate: 3, sourceUrl: "https://entreprendre.service-public.gouv.fr/vosdroits/F23211" };
  await approve("create_payment_rate_period", { period: rates, evidence });
  onTestFinished(async () => { await db.invoicePenaltyPeriod.delete({ where: { startsOn: new Date(rates.startsOn) } }); });
  const rateUpdate = { startsOn: rates.startsOn, changes: { legalRate: 2.9 }, evidence };
  const expired = await preview("update_payment_rate_period", rateUpdate);
  vi.setSystemTime(new Date("2026-12-15T12:16:00Z"));
  await call("update_payment_rate_period", { ...rateUpdate, previewToken: expired.previewToken,
    requestId: request("expired"), confirmed: true }, /expired/i);
  await approve("update_payment_rate_period", rateUpdate);
  expect((await call("list_payment_rate_periods")).periods).toContainEqual({ ...rates, legalRate: 2.9, source: "configured" });

  const historical = await db.invoice.create({ data: { clientId: client.id, invoiceNumber: `${profile.sequencePrefix}-000003`,
    issueDate: new Date("2026-12-01"), dueDate: new Date("2026-12-08"), status: "Cancelled", total: 250 } });
  const cutover = { issuerId, lastNumber: 3, lastIssueDate: "2026-12-01", reason: "Synthetic historical numbering register reviewed and approved." };
  await call("preview_numbering_cutover", { ...cutover, lastNumber: 2 }, /at least 3/);
  const cutoverPreview = await call("preview_numbering_cutover", cutover);
  expect(cutoverPreview.series).toBe(profile.sequencePrefix);
  const cutoverWrite = { ...cutover, previewToken: cutoverPreview.previewToken, confirmed: true, requestId: request("cutover") };
  await call("approve_numbering_cutover", cutoverWrite);
  await call("approve_numbering_cutover", { ...cutoverWrite, requestId: request("second-cutover") }, /already been approved/i);

  const draft = await call("create_invoice", { clientId: client.id, contractId: contract.id, issueDate: "2026-12-15",
    billingPeriodStart: "2026-12-01", billingPeriodEnd: "2026-12-31", installmentSlot: 2,
    items: [{ description: "Support", quantity: 1, unitPrice: 500, billingCategory: "Installment" }],
    requestId: request("inherited-draft") });
  expect(await db.invoice.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ issuerId, dueDate: new Date("2026-12-22"),
    vatTreatment: "Franchise", currency: "EUR", status: "Draft", taxAmount: 0 });
  const blocked = await call("check_invoice_compliance", { invoiceId: draft.id });
  expect(blocked.findings).toContainEqual(expect.objectContaining({ code: "service_date", mcpTools: ["update_invoice"] }));
  await call("issue_invoice", { invoiceId: draft.id, requestId: request("issue"), confirmed: true }, /Enter when the billed services/);
  const reference = `DECEMBER-${suffix}`;
  await call("update_invoice", { invoiceId: draft.id, requestId: request("record-completion"), changes: {
    invoiceNumber: reference, serviceDate: "2026-12-15", serviceApprovalEvidence: evidence,
  } });
  expect(await call("preview_invoice", { invoiceId: draft.id })).toMatchObject({
    findings: [], draftReference: reference, nextInvoiceNumber: `${profile.sequencePrefix}-000004`,
    serviceDate: "2026-12-15", billingPeriodStart: "2026-12-01", billingPeriodEnd: "2026-12-31",
  });
  await call("issue_invoice", { invoiceId: draft.id, requestId: request("issue"), confirmed: true });
  const issued = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
  expect(issued.invoiceNumber).toBe(`${profile.sequencePrefix}-000004`);
  expect(JSON.parse(issued.legalSnapshot!).pdf).toMatchObject({ invoice: { purchaseOrder: "PO-FIXTURE", paymentMethod: "DirectDebit" } });
  const document = await db.document.findFirstOrThrow({ where: { invoiceId: issued.id, isArchived: false } });
  const originalPdf = await StorageService.getFileBuffer(document.storagePath);
  await approve("update_invoice_issuer", { issuerId, changes: { bic: "NEWBICXX" }, evidence }, "banking");
  expect(await db.invoice.findUniqueOrThrow({ where: { id: issued.id } })).toEqual(issued);
  expect(await StorageService.getFileBuffer(document.storagePath)).toEqual(originalPdf);
  expect(await db.invoice.findUniqueOrThrow({ where: { id: historical.id } })).toEqual(historical);
  const audit = await db.configurationAudit.findMany({ where: { actorId: ownerId, source: "mcp" } });
  expect(audit.map(({ operation }) => operation)).toEqual(expect.arrayContaining([
    "create_invoice_issuer", "update_invoice_issuer", "update_client", "update_contract_invoice_terms",
    "create_payment_rate_period", "update_payment_rate_period", "approve_numbering_cutover",
  ]));
  expect(JSON.stringify(audit)).not.toContain(profile.iban);
  expect(JSON.stringify(audit)).not.toContain("NEWBICXX");
  const standalone = await call("create_invoice", { clientId: client.id, issueDate: "2026-12-15",
    items: [{ description: "Independent consulting", quantity: 1, unitPrice: 70 }],
    requestId: request("standalone"), confirmed: true });
  const review = await call("preview_invoice", { invoiceId: standalone.id });
  expect(review).toMatchObject({ dueDate: "2026-12-27", total: 70, currency: "GBP", pdfUrl: expect.any(String) });
  expect(review.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "service_date" })]));
  await approve("reset_configuration_defaults", { fields: ["defaultPaymentTerms", "defaultCurrency"] });
  expect((await call("get_application_settings")).settings).toMatchObject({ defaultPaymentTerms: 30, defaultCurrency: "EUR" });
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
    "search", "fetch", "billflow_collections", "list_clients", "get_financial_summary", "check_invoice_compliance", "list_contract_installments",
    "list_invoice_issuers", "get_invoice_audit", "preview_invoice_correction", "get_invoice_correction_history",
    "get_application_settings", "get_configuration_schema", "get_effective_configuration", "get_configuration_history", "preview_configuration_changes",
    "get_invoice_issuer", "get_client", "get_contract_invoice_terms", "list_payment_rate_periods", "preview_numbering_cutover", "check_configuration_readiness",
    "preview_invoice", "list_trashed_invoices", "get_payment_request", "get_contract_payment_request", "list_contract_payment_requests",
    "preview_invoice_deletion", "list_recurring_draft_schedules", "preview_invoice_reminder", "list_invoice_payments",
    "configure_recurring_draft_schedule", "prepare_recurring_draft", "classify_document",
    "create_contract", "update_contract", "create_client", "create_invoice", "update_invoice", "import_invoice", "set_invoice_trash",
    "delete_invoice", "bulk_delete_invoices", "restore_invoice",
    "apply_invoice_correction", "regenerate_draft_invoice_pdf", "issue_invoice",
    "create_replacement_invoice", "create_credit_note", "create_quote", "prepare_installment_invoice", "create_contract_payment_request",
    "record_contract_advance", "cancel_contract_payment_request", "review_historical_installment", "record_payment", "correct_payment_date", "send_invoice", "upload_document",
    "apply_configuration_changes", "create_invoice_issuer", "update_invoice_issuer", "update_client", "update_contract_invoice_terms",
    "create_payment_rate_period", "update_payment_rate_period", "approve_numbering_cutover",
    "update_application_settings", "reset_configuration_defaults", "set_billing_preferences", "archive_invoice_issuer",
  ]);
  expect(result.tools[0]._meta.securitySchemes).toEqual([{ type: "oauth2", scopes: [MCP_SCOPE] }]);
  const configurationWrites = new Set([
    "apply_configuration_changes", "update_application_settings", "reset_configuration_defaults", "set_billing_preferences", "archive_invoice_issuer",
    "create_invoice_issuer", "update_invoice_issuer", "update_client", "update_contract_invoice_terms",
    "create_payment_rate_period", "update_payment_rate_period", "approve_numbering_cutover",
  ]);
  const confirmations = new Set([
    "configure_recurring_draft_schedule", "prepare_recurring_draft", "classify_document", "create_contract", "update_contract", "apply_invoice_correction",
    "create_client", "import_invoice", "correct_payment_date", "set_invoice_trash", "regenerate_draft_invoice_pdf", "issue_invoice",
    "prepare_installment_invoice", "create_contract_payment_request", "record_contract_advance", "review_historical_installment",
    "create_replacement_invoice", "create_credit_note", "send_invoice", ...configurationWrites,
    "delete_invoice", "bulk_delete_invoices", "restore_invoice", "cancel_contract_payment_request",
  ]);
  const writes = result.tools.filter((tool: { annotations: { readOnlyHint: boolean } }) => !tool.annotations.readOnlyHint);
  expect(writes).toHaveLength(40);
  for (const { name, inputSchema, _meta } of writes) {
    expect(_meta.securitySchemes).toEqual([{ type: "oauth2", scopes: [MCP_SCOPE, MCP_WRITE_SCOPE] }]);
    expect(inputSchema.additionalProperties, name).toBe(false);
    if (configurationWrites.has(name)) expect(inputSchema.required, name).toContain("previewToken");
    if (confirmations.has(name)) {
      expect(inputSchema.properties.confirmed, name).toMatchObject({ type: "boolean", const: true });
      expect(inputSchema.required, name).toContain("confirmed");
    } else if (["create_invoice", "update_invoice"].includes(name)) {
      expect(inputSchema.required, name).not.toContain("confirmed");
    } else {
      expect(inputSchema.properties, name).not.toHaveProperty("confirmed");
    }
  }
  const creation = writes.find(({ name }: { name: string }) => name === "create_invoice").inputSchema;
  expect(creation.required).not.toContain("dueDate");
  expect(creation.required).not.toContain("currency");
  expect(creation.properties).toHaveProperty("paymentMethod");
  expect(creation.properties).toHaveProperty("billingMode");
  expect(creation.properties.items.items.properties).toHaveProperty("billingCategory");
  const termsUpdate = writes.find(({ name }: { name: string }) => name === "update_contract_invoice_terms").inputSchema;
  expect(termsUpdate.properties.changes.properties).toHaveProperty("recurringInvoiceTerms");
  const blocked = await mcp(rpc("tools/call", issued.access_token, { name: "create_client", arguments: {
    requestId: "readonly-scope", companyName: "Read-only client", email: "readonly@example.invalid", confirmed: true,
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
  const configDenied = await mcp(rpc("tools/call", issued.access_token, { name: "update_client", arguments: {
    clientId: "fictional-id", changes: { customerType: "Business" }, evidence: "Reviewed synthetic billing records.",
    requestId: "readonly-config", confirmed: true, previewToken: `1800000000000.${"0".repeat(64)}`,
  } }));
  expect((await configDenied.json()).result._meta["mcp/www_authenticate"][0]).toContain("insufficient_scope");
  const bulkDenied = await mcp(rpc("tools/call", issued.access_token, { name: "apply_configuration_changes", arguments: {
    proposals: [{ action: "reset_configuration_defaults", fields: ["defaultCurrency"] }],
    requestId: "readonly-bulk", confirmed: true, previewToken: `1800000000000.${"0".repeat(64)}`,
  } }));
  expect((await bulkDenied.json()).result._meta["mcp/www_authenticate"][0]).toContain("insufficient_scope");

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
    customerType: "Business", address: "1 rue de l’exemple", postalCode: "75001", city: "Paris", confirmed: true });
  const issuer = await db.invoiceIssuer.create({ data: {
    legalName: "Example test issuer", legalForm: "EI", companyName: "Example test issuer", country: "France", businessSize: "Micro",
    address: "1 rue du test", postalCode: "75001", city: "Paris", siren: "732829320", siret: "73282932000074",
    earlyDiscount: "néant", paymentMethod: "BankTransfer", sequencePrefix: `MCP-${suffix.toUpperCase()}`, cutoverApprovedAt: new Date("2026-12-15"),
  } });
  const operations = ["create_client", "create_invoice", "update_invoice", "move-draft-to-trash",
    "restore-draft", "issue_invoice", "create_quote", "upload_document", "record_payment", "delete_invoice", "restore_invoice",
    "bulk_delete_invoices", "cancel_contract_payment_request"];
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
    const trash = { requestId: request("move-draft-to-trash"), invoiceId, action: "trash", confirmed: true };
    await call("set_invoice_trash", { ...trash, confirmed: false }, true);
    const moved = await call("set_invoice_trash", trash);
    expect(moved).toMatchObject({ id: invoiceId, inTrash: true });
    expect(await call("set_invoice_trash", trash)).toEqual(moved);
    expect((await call("list_trashed_invoices", {})).invoices).toContainEqual(expect.objectContaining({ id: invoiceId }));
    expect(await call("set_invoice_trash", { ...trash, requestId: request("restore-draft"), action: "restore" }))
      .toMatchObject({ id: invoiceId, inTrash: false });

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

    const payment = { requestId: request("record_payment"), invoiceId, amount: 100, currency: "XTS", paymentDate: "2026-12-15", paymentMethod: "BankTransfer" };
    const paid = await call("record_payment", payment);
    expect(paid).toMatchObject({ amount: 100, remainingBalance: 200 });
    expect(await call("record_payment", payment)).toEqual(paid);
    expect(await call("list_invoice_payments", { invoiceId })).toMatchObject({ payments: [{ id: paid.paymentId, amount: 100 }] });
    expect(await call("correct_payment_date", { requestId: request("correct-date"), paymentId: paid.paymentId,
      paymentDate: "2026-12-14", evidence: "Verified bank statement date.", confirmed: true })).toMatchObject({
      payment: { id: paid.paymentId, paymentDate: "2026-12-14T00:00:00.000Z" },
    });
    expect(await call("record_payment", { ...payment, requestId: request("overpayment"), amount: 250 }, true)).toMatchObject({ text: expect.stringContaining("remaining balance") });
    const summary = await call("get_financial_summary", { startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(summary.totals).toContainEqual({ currency: "XTS", invoiced: 300, collected: 100, outstanding: 200, overdue: 200, invoiceCount: 1, paymentCount: 1 });

    const contract = await db.contract.create({ data: { clientId: client.id, title: "Lifecycle fixture", contractNumber: `CTR-${suffix}`,
      startDate: new Date("2026-12-01"), amount: 1000 } });
    const seedInvoice = (name: string, status = "Draft") => db.invoice.create({ data: {
      clientId: client.id, contractId: contract.id, invoiceNumber: `${name}-${suffix}`, status, total: 500,
      issueDate: new Date("2026-12-15"), dueDate: new Date("2026-12-22"),
    } });
    const seedRequest = (draftId: string, slot: number, referenceSuffix = String(slot)) => {
      const installmentKey = `${contract.id}:2026-12-01:${slot}`;
      return db.contractPaymentRequest.create({ data: { invoiceId: draftId, contractId: contract.id, installmentKey,
        activeInstallmentKey: installmentKey, reference: `DP-20261215-${suffix}-${referenceSuffix}`,
        snapshot: { invoice: { total: 500, currency: "EUR" } } } });
    };
    const linkedDraft = await seedInvoice("LINKED");
    const linkedRequest = await seedRequest(linkedDraft.id, 1);
    expect(await call("get_contract_payment_request", { reference: linkedRequest.reference })).toMatchObject({
      id: linkedRequest.id, status: "Pending", amountReceived: 0,
    });
    const preview = await call("preview_invoice_deletion", { invoiceId: linkedDraft.id });
    expect(preview.invoices).toMatchObject([{ id: linkedDraft.id, cancelPaymentRequest: true, blocker: null }]);
    const deletion = { invoiceId: linkedDraft.id, requestId: request("delete_invoice"), confirmed: true, previewToken: preview.previewToken };
    await call("delete_invoice", { ...deletion, confirmed: false, cancelUnpaidRequests: true }, true);
    expect(await call("delete_invoice", deletion, true)).toMatchObject({ text: expect.stringContaining("Approve cancellation") });
    const deleted = await call("delete_invoice", { ...deletion, cancelUnpaidRequests: true });
    expect(deleted).toMatchObject({ inTrash: true, cancelledPaymentRequestId: linkedRequest.id, paymentRequest: { status: "Cancelled" } });
    expect(await call("delete_invoice", { ...deletion, cancelUnpaidRequests: true })).toEqual(deleted);
    expect(await db.configurationAudit.count({ where: { entityId: linkedRequest.id, operation: "cancel_contract_payment_request" } })).toBe(1);
    expect((await call("list_trashed_invoices", {})).invoices).toContainEqual(expect.objectContaining({ id: linkedDraft.id }));
    expect(await call("restore_invoice", { invoiceId: linkedDraft.id, requestId: request("restore_invoice"), confirmed: true })).toMatchObject({ inTrash: false });
    expect(await call("get_payment_request", { invoiceId: linkedDraft.id })).toMatchObject({ id: linkedRequest.id, status: "Cancelled" });

    const standalone = await seedRequest(linkedDraft.id, 1, "NEW");
    const cancellation = { paymentRequestId: standalone.id, requestId: request("cancel_contract_payment_request"), confirmed: true };
    const cancelled = await call("cancel_contract_payment_request", cancellation);
    expect(cancelled).toMatchObject({ status: "Cancelled" });
    expect(await call("cancel_contract_payment_request", cancellation)).toEqual(cancelled);
    expect((await call("list_contract_payment_requests", { invoiceId: linkedDraft.id, status: "Cancelled" })).requests).toHaveLength(2);

    const bulkDraft = await seedInvoice("BULK");
    const bulkRequest = await seedRequest(bulkDraft.id, 2);
    const partlyPaid = await seedInvoice("PARTIAL");
    const partialRequest = await seedRequest(partlyPaid.id, 3);
    await db.contractPaymentRequest.update({ where: { id: partialRequest.id }, data: { status: "PartiallyPaid", receipts: { create: {
      amount: 200, receivedOn: new Date("2026-12-15"), reference: `${partialRequest.reference}-RECEIPT`, evidence: "Verified bank transfer",
    } } } });
    const statuses = ["Draft", "Cancelled", "PartiallyPaid"];
    const stale = await call("preview_invoice_deletion", { statuses });
    const cancelledInvoice = await seedInvoice("CANCELLED", "Cancelled");
    const bulk = { statuses, requestId: request("bulk_delete_invoices"), confirmed: true, cancelUnpaidRequests: true };
    expect(await call("bulk_delete_invoices", { ...bulk, previewToken: stale.previewToken }, true)).toMatchObject({ text: expect.stringContaining("changed") });
    expect(await db.invoice.findUnique({ where: { id: bulkDraft.id } })).toMatchObject({ isArchived: false });
    const reviewed = await call("preview_invoice_deletion", { statuses });
    expect(reviewed.invoices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: cancelledInvoice.id, blocker: null }),
      expect.objectContaining({ id: bulkDraft.id, cancelPaymentRequest: true }),
      expect.objectContaining({ id: partlyPaid.id, blocker: expect.stringContaining("200.00 EUR of 500.00 EUR") }),
      expect.objectContaining({ id: invoiceId, blocker: expect.stringContaining("Only unissued drafts") }),
    ]));
    const batch = await call("bulk_delete_invoices", { ...bulk, previewToken: reviewed.previewToken });
    expect(batch.moved).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: linkedDraft.id, inTrash: true }),
      expect.objectContaining({ id: cancelledInvoice.id, inTrash: true }),
      expect.objectContaining({ id: bulkDraft.id, cancelledPaymentRequestId: bulkRequest.id }),
    ]));
    expect(batch.blocked).toContainEqual(expect.objectContaining({ id: partlyPaid.id }));
    expect(await call("bulk_delete_invoices", { ...bulk, previewToken: reviewed.previewToken })).toEqual(batch);
    expect(await db.contractAdvanceReceipt.count({ where: { paymentRequestId: partialRequest.id } })).toBe(1);
    expect(await db.payment.count({ where: { invoiceId } })).toBe(1);
  } finally {
    const documents = await db.document.findMany({ where: { clientId: client.id }, select: { storagePath: true } });
    await Promise.all(documents.map(({ storagePath }) => StorageService.deleteFile(storagePath)));
    await db.document.deleteMany({ where: { clientId: client.id } });
    await db.contractAdvanceReceipt.deleteMany({ where: { paymentRequest: { invoice: { clientId: client.id } } } });
    await db.contractPaymentRequest.deleteMany({ where: { invoice: { clientId: client.id } } });
    await db.payment.deleteMany({ where: { invoice: { clientId: client.id } } });
    await db.invoice.deleteMany({ where: { clientId: client.id } });
    await db.contract.deleteMany({ where: { clientId: client.id } });
    await db.client.delete({ where: { id: client.id } });
    await db.invoiceIssuer.delete({ where: { id: issuer.id } });
    const operationIds = operations.map((tool) => operationId(tool, request(tool)));
    if (invoiceId) operationIds.push(operationId("send_invoice", invoiceId));
    await db.mcpOperation.deleteMany({ where: { id: { in: operationIds } } });
  }
}, 25_000);
