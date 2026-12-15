import { randomBytes } from "node:crypto";
import { ContractPaymentRequestStatus } from "@prisma/client";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";
import db from "@/lib/db";
import { calculateInvoiceTotals, calculateItemTotal, roundMoney } from "@/lib/financial";
import { INVOICE_TAX_RATE } from "@/lib/invoice";
import { ClientSchema, ContractAdvanceReceiptFields, ContractSchema, DocumentClassification, HistoricalInstallmentFields, InvoiceFields, InvoiceItemSchema,
  InvoiceSchema, PaymentSchema, PrepareInstallmentFields, RecurringScheduleFields, SaveInvoiceSchema } from "@/schemas";
import { ClientService } from "@/services/client.service";
import { ContractService } from "@/services/contract.service";
import { RecurringBillingService } from "@/services/recurring.service";
import { previewInvoiceReminder } from "@/services/invoice-notification.service";
import { DocumentService } from "@/services/document.service";
import { InvoiceService } from "@/services/invoice.service";
import { PaymentService } from "@/services/payment.service";
import { PdfService } from "@/services/pdf.service";
import { chatGptFile, downloadChatGptFile } from "./attachments";
import { MCP_RESOURCE_METADATA_PATH, MCP_SCOPE, MCP_WRITE_SCOPE } from "./http-config";
import { BillFlowActionError, operationId, operationResult, requestHash, runMutation, type BillFlowTransaction } from "./mutations";
import { sendInvoice } from "./send-invoice";
import { InvoiceComplianceError } from "@/lib/invoice-compliance";
import { revenueInvoices } from "@/lib/invoice-accounting";
import { InvoiceCorrectionService } from "@/services/invoice-correction.service";
import { InvoiceIssuanceService } from "@/services/invoice-issuance.service";
import { auditInvoiceVault } from "@/services/invoice-audit-db";
import { filterAudit } from "@/services/invoice-audit.service";
import { ConfigurationError } from "@/services/invoice-configuration.service";
import { auditConfiguration } from "@/services/configuration-audit.service";
import { registerConfigurationReads, registerConfigurationWrites } from "./configuration-tools";
import { getInstallmentPlan, reviewHistoricalInstallment } from "@/services/contract-billing.service";
import { cancelContractPaymentRequest, createContractPaymentRequest, paymentRequestSummary, recordContractAdvance, requestReceipts } from "@/services/payment-request.service";
import type { InvoicePdfData } from "@/services/pdf.service";
import { billingAmounts } from "@/lib/contract-billing";
import { dateKey } from "@/lib/invoice-compliance";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const requestId = z.string().trim().min(8).max(120).describe("A fresh unique ID for this action. Reuse it with the same details if retrying.");
const confirmation = z.literal(true).describe("Set to true only after the user has explicitly approved this action.");
const recordId = z.string().regex(/^[A-Za-z0-9_:-]{1,120}$/);
const deletionStatuses = z.array(z.enum(["Draft", "Cancelled", "Issued", "Sent", "Paid", "PartiallyPaid", "Overdue", "Superseded"])).min(1)
  .describe("Include every active invoice with any of these statuses. Only drafts and cancelled invoices can move to Trash.");
const deletionApproval = z.object({ requestId, confirmed: confirmation,
  previewToken: z.string().regex(/^[a-f0-9]{64}$/).describe("The token from reviewing these exact invoices in preview_invoice_deletion."),
  cancelUnpaidRequests: z.boolean().default(false).describe("Set true only if the owner approved cancelling the unpaid payment requests shown in the preview."),
});
const date = z.string().date().describe("Calendar date in YYYY-MM-DD format (UTC).");
const currency = z.string().regex(/^[A-Z]{3}$/);
const invoicePatch = InvoiceFields.partial().extend({ vatNotice: InvoiceFields.shape.vatNotice.nullable() }).strict();
const documentTypes = z.enum(["Contract", "SignedContract", "Invoice", "Receipt", "Quote", "TaxDocument", "Identification", "Other"]);
const contractDetails = ContractSchema.pick({ clientId: true, title: true, contractNumber: true, description: true,
  startDate: true, endDate: true, renewalDate: true, signedDate: true, amount: true, currency: true, billingFrequency: true,
  paymentTerms: true, status: true, notes: true }).extend({ startDate: date, currency: currency.default("EUR"),
  endDate: date.nullable().optional(), renewalDate: date.nullable().optional(), signedDate: date.nullable().optional() });

function ownerId(auth: AuthInfo) {
  const id = auth.extra?.ownerId;
  if (typeof id !== "string" || !id) throw new ConfigurationError("A BillFlow owner connection is required.");
  return id;
}

function result(data: Record<string, unknown>): CallToolResult {
  return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

function unavailable(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function key(id: string, prefix: string) {
  return id.startsWith(`${prefix}:`) ? id.slice(prefix.length + 1) : id;
}

function url(base: URL, type: "client" | "invoice" | "document", id: string) {
  return new URL(type === "document" ? `/documents#document-${encodeURIComponent(id)}` : `/${type}s/${encodeURIComponent(id)}`, base).href;
}

function invoiceResult(invoice: { id: string; invoiceNumber: string; status: string; currency: string; total: number; client: { email: string } }) {
  return { id: invoice.id, invoiceNumber: invoice.invoiceNumber, status: invoice.status, currency: invoice.currency,
    total: invoice.total, recipientEmail: invoice.client.email };
}

async function financialSummary(startDate: string, endDate: string) {
  if (startDate > endDate) throw new BillFlowActionError("The start date must be on or before the end date.");
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T23:59:59.999Z`);
  const [invoices, payments, requests] = await db.$transaction([
    db.invoice.findMany({ where: { ...revenueInvoices, issueDate: { lte: end } },
      select: { issueDate: true, dueDate: true, total: true, subtotal: true, currency: true, id: true,
        advanceInvoice: { select: { subtotal: true } }, items: { select: { billingCategory: true, total: true } },
        installmentReview: { select: { amount: true } } } }),
    db.payment.findMany({ where: { paymentDate: { lte: end }, invoice: revenueInvoices },
      select: { paymentDate: true, invoiceId: true, amount: true, invoice: { select: { currency: true } } } }),
    db.contractPaymentRequest.findMany({ where: { createdAt: { lte: end } },
      select: { createdAt: true, snapshot: true, invoice: { select: { issuedAt: true } },
        receipts: { where: { receivedOn: { gte: start, lte: end } }, select: { amount: true } } } }),
  ]);
  const contractBilling = new Map<string, { currency: string; installmentNet: number; supplementaryNet: number;
    paymentRequestsCreated: number; advancesReceived: number; pendingReconciliation: number }>();
  const billingFor = (currency: string) => {
    const row = contractBilling.get(currency) ?? { currency, installmentNet: 0, supplementaryNet: 0,
      paymentRequestsCreated: 0, advancesReceived: 0, pendingReconciliation: 0 };
    contractBilling.set(currency, row);
    return row;
  };
  const totals = new Map<string, { currency: string; invoiced: number; collected: number; outstanding: number; overdue: number; invoiceCount: number; paymentCount: number }>();
  const summaryFor = (code: string) => {
    const currency = code.toUpperCase();
    const summary = totals.get(currency) ?? { currency, invoiced: 0, collected: 0, outstanding: 0, overdue: 0, invoiceCount: 0, paymentCount: 0 };
    totals.set(currency, summary);
    return summary;
  };
  const paidByInvoice = new Map<string, number>();
  for (const payment of payments) {
    const amount = Math.round(roundMoney(payment.amount) * 100);
    paidByInvoice.set(payment.invoiceId, (paidByInvoice.get(payment.invoiceId) ?? 0) + amount);
    if (payment.paymentDate >= start) {
      const summary = summaryFor(payment.invoice.currency);
      summary.collected += amount;
      summary.paymentCount++;
    }
  }
  for (const invoice of invoices) {
    const total = Math.round(roundMoney(invoice.total) * 100);
    const balance = Math.max(0, total - (paidByInvoice.get(invoice.id) ?? 0));
    if (invoice.issueDate < start && balance === 0) continue;
    const summary = summaryFor(invoice.currency);
    if (invoice.issueDate >= start) {
      summary.invoiced += total;
      summary.invoiceCount++;
      const amounts = invoice.installmentReview ? { installment: invoice.installmentReview.amount,
        supplementary: roundMoney(invoice.subtotal - invoice.installmentReview.amount) } : billingAmounts(invoice.items);
      if (amounts.installment || amounts.supplementary) {
        const row = billingFor(invoice.currency);
        row.installmentNet = roundMoney(row.installmentNet + amounts.installment - (invoice.advanceInvoice?.subtotal ?? 0));
        row.supplementaryNet = roundMoney(row.supplementaryNet + amounts.supplementary);
      }
    }
    summary.outstanding += balance;
    if (invoice.dueDate.toISOString().slice(0, 10) < endDate) summary.overdue += balance;
  }
  for (const request of requests) {
    const snapshot = request.snapshot as unknown as InvoicePdfData;
    const row = billingFor(snapshot.invoice.currency);
    if (request.createdAt >= start) row.paymentRequestsCreated++;
    for (const receipt of request.receipts) {
      row.advancesReceived = roundMoney(row.advancesReceived + receipt.amount);
      if (!request.invoice.issuedAt || request.invoice.issuedAt > end) row.pendingReconciliation =
        roundMoney(row.pendingReconciliation + receipt.amount);
      if (!request.invoice.issuedAt) {
        const summary = summaryFor(snapshot.invoice.currency);
        summary.collected += Math.round(receipt.amount * 100);
        summary.paymentCount++;
      }
    }
  }
  return {
    startDate, endDate, timezone: "UTC", balanceAsOf: endDate,
    contractBilling: [...contractBilling.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    totals: [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency)).map((row) => ({
      ...row, invoiced: row.invoiced / 100, collected: row.collected / 100, outstanding: row.outstanding / 100, overdue: row.overdue / 100,
    })),
  };
}

async function activeClient({ tx }: BillFlowTransaction, id: string) {
  const client = await tx.client.findFirst({ where: { id: key(id, "client"), isArchived: false } });
  if (!client) throw new BillFlowActionError("Choose an active client using list_clients.");
  return client;
}

export function registerBusinessTools(server: McpServer, base: URL, oauthScopes?: string[]) {
  const readMeta = oauthScopes ? { securitySchemes: [{ type: "oauth2", scopes: oauthScopes }] } : undefined;
  server.registerTool("list_clients", {
    description: "List BillFlow clients and their billing contacts. Search by company, contact name, or email. Use the client ID for invoice and quote creation.",
    inputSchema: { query: z.string().trim().max(200).optional(), cursor: recordId.optional(), limit: z.number().int().min(1).max(50).default(20), includeArchived: z.boolean().default(false) },
    annotations: READ_ONLY, _meta: readMeta,
  }, async ({ query, cursor, limit, includeArchived }) => {
    try {
      const needle = { contains: query };
      const clients = await db.client.findMany({
        where: { ...(includeArchived ? {} : { isArchived: false }), ...(query ? { OR: [{ companyName: needle }, { contactName: needle }, { email: needle }] } : {}) },
        orderBy: [{ companyName: "asc" }, { id: "asc" }], take: limit + 1,
        ...(cursor && { cursor: { id: key(cursor, "client") }, skip: 1 }),
        select: { id: true, companyName: true, contactName: true, email: true, phone: true, address: true, city: true,
          postalCode: true, country: true, vatNumber: true, siret: true, siren: true, customerType: true, purchaseOrderRequired: true, isArchived: true },
      });
      const page = clients.slice(0, limit);
      return result({ clients: page.map((client) => ({ ...client, url: url(base, "client", client.id) })), nextCursor: clients.length > limit ? page.at(-1)?.id : null });
    } catch { return unavailable("BillFlow could not list clients. Try searching again without a cursor."); }
  });

  server.registerTool("get_financial_summary", {
    description: "Get invoiced revenue and payments for an inclusive UTC date range, plus outstanding and overdue balances as of the end date. Uses active, non-draft, non-cancelled invoices and reports each currency separately.",
    inputSchema: { startDate: date, endDate: date },
    annotations: READ_ONLY, _meta: readMeta,
  }, async ({ startDate, endDate }) => {
    try { return result(await financialSummary(startDate, endDate)); }
    catch (error) { return unavailable(error instanceof BillFlowActionError ? error.message : "BillFlow could not calculate the financial summary."); }
  });

  server.registerTool("check_invoice_compliance", {
    description: "Check draft readiness for issuance and list missing invoice details or conflicting terms.",
    inputSchema: { invoiceId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId }) => {
    try {
      const { findings, nextInvoiceNumber } = await InvoiceService.previewDraft(key(invoiceId, "invoice"));
      return result({ findings, nextInvoiceNumber });
    }
    catch { return unavailable("Choose a draft. Use the historical audit for issued invoices."); }
  });
  server.registerTool("list_contract_installments", {
    description: "Preview the selected recurring period, proposed deadline, each installment and its invoiced and remaining amounts, historic review risks, payment requests and advance eligibility.",
    inputSchema: z.object({ contractId: recordId, periodDay: date }).strict(), annotations: READ_ONLY, _meta: readMeta,
  }, async ({ contractId, periodDay }) => {
    try { return result(await getInstallmentPlan(key(contractId, "contract"), periodDay)); }
    catch { return unavailable("Choose a date covered by reviewed recurring invoice terms."); }
  });
  server.registerTool("list_invoice_issuers", {
    description: "List configured legal issuers, including the French default and numbering readiness.",
    inputSchema: { includeArchived: z.boolean().default(false) },
    annotations: READ_ONLY, _meta: readMeta,
  }, async ({ includeArchived }) => {
    const [issuers, settings] = await db.$transaction([
      db.invoiceIssuer.findMany({ where: includeArchived ? {} : { isArchived: false }, orderBy: { legalName: "asc" }, select: { id: true, legalName: true, legalForm: true, country: true, isArchived: true,
        siren: true, siret: true, defaultVatTreatment: true, defaultCurrency: true, paymentMethod: true, cutoverApprovedAt: true } }),
      db.companySettings.findFirst({ orderBy: { id: "asc" }, select: { defaultIssuerId: true } }),
    ]);
    return result({ issuers: issuers.map((issuer) => ({ ...issuer, isDefault: issuer.id === settings?.defaultIssuerId })) });
  });
  server.registerTool("get_invoice_audit", {
    description: "Read original-PDF audit results, including records that require manual review.",
    inputSchema: {
      invoiceId: recordId.optional(), clientId: recordId.optional(), issuerId: recordId.optional(), year: z.string().regex(/^\d{4}$/).optional(),
      status: z.string().max(80).optional(), issue: z.string().max(80).optional(), offset: z.number().int().min(0).default(0),
    }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ offset, ...filters }) => {
    try {
      const rows = filterAudit(await auditInvoiceVault(), {
        ...filters, invoiceId: filters.invoiceId && key(filters.invoiceId, "invoice"), clientId: filters.clientId && key(filters.clientId, "client"),
      });
      return result({ rows: rows.slice(offset, offset + 20), total: rows.length, nextOffset: offset + 20 < rows.length ? offset + 20 : null });
    } catch { return unavailable("The historical audit could not read the invoice register."); }
  });
  server.registerTool("preview_invoice_correction", {
    description: "Preview a correction using a prepared draft, including the required method, receipts and blockers. Present the review to the owner before applying the correction with its fingerprint.",
    inputSchema: { invoiceId: recordId, draftId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId, draftId }) => {
    try { return result(await InvoiceCorrectionService.preview({ originalId: key(invoiceId, "invoice"), draftId: key(draftId, "invoice") })); }
    catch (error) { return unavailable(error instanceof Error ? error.message : "The correction preview is unavailable."); }
  });
  server.registerTool("get_invoice_correction_history", {
    description: "Read the original, replacement and any credit note linked to an invoice.",
    inputSchema: { invoiceId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId }) => result({ corrections: await InvoiceCorrectionService.history(key(invoiceId, "invoice")) }));

  // The local stdio server retains its read-only trust boundary.
  if (!oauthScopes) return;
  registerConfigurationReads(server, base, oauthScopes);
  server.registerTool("preview_invoice", {
    description: "Review a saved draft, its invoice lines, PDF link and issuance findings before authorizing issuance.",
    inputSchema: { invoiceId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId }) => {
    const id = key(invoiceId, "invoice");
    try {
      const { invoice, findings, nextInvoiceNumber } = await InvoiceService.previewDraft(id);
      return result({ ...invoiceResult(invoice), issueDate: dateKey(invoice.issueDate), dueDate: dateKey(invoice.dueDate),
        draftReference: invoice.draftReference ?? invoice.invoiceNumber, nextInvoiceNumber, billingMode: invoice.billingMode ?? "Completed",
        serviceDate: dateKey(invoice.serviceDate) || null, advancePaymentDate: dateKey(invoice.advancePaymentDate) || null,
        billingPeriodStart: dateKey(invoice.billingPeriodStart) || null, billingPeriodEnd: dateKey(invoice.billingPeriodEnd) || null,
        installmentSlot: invoice.installmentSlot, serviceApprovalEvidence: invoice.serviceApprovalEvidence,
        items: invoice.items, subtotal: invoice.subtotal, taxAmount: invoice.taxAmount, findings,
        pdfUrl: invoice.pdfUrl && new URL(invoice.pdfUrl, base).href, url: url(base, "invoice", id) });
    } catch { return unavailable("Choose an active draft invoice."); }
  });
  server.registerTool("list_trashed_invoices", {
    description: "Find drafts and cancelled invoices in Trash. Use the invoice ID to restore a record after owner approval.",
    inputSchema: { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(20) },
    annotations: READ_ONLY, _meta: readMeta,
  }, async ({ offset, limit }) => {
    const records = await InvoiceService.getInvoices({ archivedOnly: true, offset, limit: limit + 1 });
    const invoices = records.slice(0, limit).map(({ id, invoiceNumber, status, client, currency, total }) => ({
      id, invoiceNumber, status, clientName: client.companyName, currency, total, url: url(base, "invoice", id),
    }));
    return result({ invoices, nextOffset: records.length > limit ? offset + limit : null });
  });
  function paymentRequestResult(request: Parameters<typeof paymentRequestSummary>[0]) {
    return { ...paymentRequestSummary(request), invoiceUrl: url(base, "invoice", request.invoiceId) + `#payment-request-${request.id}`,
      pdfUrl: new URL(`/api/payment-requests/${encodeURIComponent(request.id)}`, base).href };
  }
  async function paymentRequestByInvoice(invoiceId: string) {
    const requests = await db.contractPaymentRequest.findMany({ where: { invoiceId: key(invoiceId, "invoice") },
      include: { receipts: requestReceipts }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    return requests.find(({ status }) => status !== "Cancelled") ?? requests[0];
  }
  server.registerTool("get_payment_request", {
    description: "Read a contractual payment request by its invoice ID, including receipt status and the PDF link.",
    inputSchema: { invoiceId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId }) => {
    const request = await paymentRequestByInvoice(invoiceId);
    if (!request) return unavailable("Choose a draft or invoice with a contractual payment request.");
    return result(paymentRequestResult(request));
  });
  server.registerTool("get_contract_payment_request", {
    description: "Read a contractual payment request, including its status, recorded receipts and PDF. Provide a payment request ID, a DP reference, or an invoice ID.",
    inputSchema: { paymentRequestId: recordId.optional(), reference: recordId.optional(), invoiceId: recordId.optional() },
    annotations: READ_ONLY, _meta: readMeta,
  }, async ({ paymentRequestId, reference, invoiceId }) => {
    if ([paymentRequestId, reference, invoiceId].filter(Boolean).length !== 1) return unavailable("Provide one payment request ID, reference or invoice ID.");
    const request = invoiceId ? await paymentRequestByInvoice(invoiceId) : await db.contractPaymentRequest.findUnique({
      where: reference ? { reference } : { id: key(paymentRequestId!, "paymentRequest") }, include: { receipts: requestReceipts },
    });
    if (!request) return unavailable("Choose an existing contractual payment request.");
    return result({ ...paymentRequestResult(request), receipts: request.receipts });
  });
  server.registerTool("list_contract_payment_requests", {
    description: "Find contractual payment requests, including cancelled requests. Filter by invoice, contract or status.",
    inputSchema: { invoiceId: recordId.optional(), contractId: recordId.optional(), status: z.nativeEnum(ContractPaymentRequestStatus).optional(),
      offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(50).default(20) },
    annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId, contractId, status, offset, limit }) => {
    const requests = await db.contractPaymentRequest.findMany({
      where: { invoiceId: invoiceId && key(invoiceId, "invoice"), contractId: contractId && key(contractId, "contract"), status },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: offset, take: limit + 1, include: { receipts: requestReceipts },
    });
    return result({ requests: requests.slice(0, limit).map(paymentRequestResult), nextOffset: requests.length > limit ? offset + limit : null });
  });
  function deletionRecord(invoice: Awaited<ReturnType<typeof InvoiceService.previewInvoiceDeletion>>["invoices"][number]) {
    return { ...invoice, url: url(base, "invoice", invoice.id),
      ...(invoice.paymentRequest && { paymentRequestUrl: url(base, "invoice", invoice.id) + `#payment-request-${invoice.paymentRequest.id}` }) };
  }
  server.registerTool("preview_invoice_deletion", {
    description: "Preview moving one invoice by ID or all active invoices matching any listed status to Trash. Show the owner the affected records, unpaid requests that would be cancelled, and blockers before asking for approval.",
    inputSchema: { invoiceId: recordId.optional(), statuses: deletionStatuses.optional() }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId, statuses }) => {
    if (Boolean(invoiceId) === Boolean(statuses)) return unavailable("Choose one invoice ID or a list of statuses for bulk deletion.");
    try {
      const preview = await InvoiceService.previewInvoiceDeletion(invoiceId ? { invoiceId: key(invoiceId, "invoice") } : { statuses: statuses! });
      return result({ ...preview, invoices: preview.invoices.map(deletionRecord) });
    } catch (error) {
      return unavailable(error instanceof BillFlowActionError ? error.message : "The deletion preview is unavailable.");
    }
  });
  server.registerTool("list_recurring_draft_schedules", {
    description: "Inspect periodic draft schedules and whether each is opted into automatic preparation. Reviewed multi-installment terms are available through get_contract_invoice_terms and list_contract_installments.",
    inputSchema: { contractId: recordId.optional() }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ contractId }) => result({ schedules: await db.recurringBilling.findMany({
    where: { ...(contractId && { contractId: key(contractId, "contract") }), contract: { isArchived: false } },
    include: { contract: { select: { title: true, contractNumber: true, status: true } } },
    orderBy: { nextInvoiceDate: "asc" }, take: 100,
  }) }));
  server.registerTool("preview_invoice_reminder", {
    description: "Preview the reminder message and check its configured timing for an issued invoice with a balance. This returns a draft message for owner review.",
    inputSchema: { invoiceId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId }) => {
    const reminder = await previewInvoiceReminder(key(invoiceId, "invoice"));
    return reminder ? result(reminder) : unavailable("Choose an issued invoice with an outstanding balance and a verified recipient.");
  });
  server.registerTool("list_invoice_payments", {
    description: "Read payments recorded against a specific invoice. Use the invoice ID returned by search or preview.",
    inputSchema: { invoiceId: recordId }, annotations: READ_ONLY, _meta: readMeta,
  }, async ({ invoiceId }) => {
    const id = key(invoiceId, "invoice");
    const invoice = await InvoiceService.getInvoiceById(id);
    if (!invoice) return unavailable("Choose an existing invoice.");
    return result({ invoiceId: id, invoiceNumber: invoice.invoiceNumber, currency: invoice.currency,
      remainingBalance: invoice.remainingBalance, payments: invoice.payments });
  });
  const scopes = [MCP_SCOPE, MCP_WRITE_SCOPE];
  const writeMeta = { securitySchemes: [{ type: "oauth2", scopes }] };
  const writeAnnotation = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  function writeTool<S extends z.ZodRawShape>(name: string, description: string, schema: z.ZodObject<S>,
    run: (input: z.output<z.ZodObject<S>>, auth: AuthInfo) => Promise<Record<string, unknown>>,
    options: { destructive?: boolean; external?: boolean; file?: boolean } = {}) {
    const inputSchema = schema.strict();
    server.registerTool(name, {
      description, inputSchema,
      annotations: { ...writeAnnotation, destructiveHint: options.destructive ?? false, openWorldHint: options.external ?? false },
      _meta: { ...writeMeta, ...(options.file && { "openai/fileParams": ["file"] }) },
    }, async (args, context) => {
      if (!context.authInfo?.scopes.includes(MCP_WRITE_SCOPE)) {
        const denied = unavailable("BillFlow needs your approval for write access before performing this action.");
        denied._meta = { "mcp/www_authenticate": [
          `Bearer error="insufficient_scope", scope="${scopes.join(" ")}", resource_metadata="${new URL(MCP_RESOURCE_METADATA_PATH, base).href}"`,
        ] };
        return denied;
      }
      try { return result(await run(inputSchema.parse(args), context.authInfo)); }
      catch (error) {
        if (error instanceof InvoiceComplianceError) return { ...result({ error: error.message, findings: error.findings }), isError: true };
        if (error instanceof BillFlowActionError) return unavailable(error.message);
        if (error instanceof ConfigurationError) return unavailable(error.message);
        if (error instanceof z.ZodError) return { ...result({ error: "Review the supplied fields.", issues: error.issues }), isError: true };
        if (error instanceof Error && /^(Choose |Enter |Confirm |Review |Record |Use |An invoice |That payment |The (invoice|issue date|next legal|payment|request|contract)|Upload rejected:|Invalid .* file:|File .*not supported|File type .*not supported)/.test(error.message)) return unavailable(error.message);
        return unavailable(`BillFlow could not finish ${name}. Check the referenced record and reuse the same request ID to retry.`);
      }
    });
  }

  writeTool("configure_recurring_draft_schedule", "Create, update, enable or disable a periodic draft schedule after owner approval. Automatic preparation produces draft PDFs.",
    RecurringScheduleFields.extend({ requestId, confirmed: confirmation }), async ({ requestId, confirmed: _confirmed, ...values }, auth) => {
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const input = { ...values, contractId: key(values.contractId, "contract") };
      return runMutation("configure_recurring_draft_schedule", requestId, { actorId: actor.id, input }, async ({ tx }) => ({
        schedule: await RecurringBillingService.configure(tx, input, actor),
      }));
    });

  writeTool("prepare_recurring_draft", "Prepare a draft for the next period of a recurring draft schedule after owner approval.",
    z.object({ requestId, confirmed: confirmation, scheduleId: recordId, force: z.boolean().default(false) }),
    async ({ requestId, scheduleId, force }, auth) =>
      runMutation("prepare_recurring_draft", requestId, { actorId: ownerId(auth), scheduleId, force },
        async (transaction) => ({ ...await RecurringBillingService.generateInvoice(scheduleId, force, transaction) })));

  writeTool("classify_document", "Change classification or associations for an available vault document after approval. Invoice originals and payment evidence are protected.",
    z.object({ requestId, documentId: recordId, confirmed: confirmation, changes: DocumentClassification }),
    async ({ requestId, documentId, changes }, auth) => {
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const id = key(documentId, "document");
      const patch = DocumentClassification.parse(Object.fromEntries(Object.entries(changes).map(([field, value]) => [
        field, value && field.endsWith("Id") ? key(value, field.slice(0, -2)) : value,
      ])));
      return runMutation("classify_document", requestId, { actorId: actor.id, id, patch }, async ({ tx }) => {
        const { previous, saved } = await DocumentService.classify(id, patch, tx);
        const { type, clientId, contractId, invoiceId, paymentId } = saved;
        const classification = { type, clientId, contractId, invoiceId, paymentId };
        await auditConfiguration(tx, actor, "classify_document", id, previous, classification);
        return { id, ...classification, url: url(base, "document", id) };
      });
    });

  writeTool("create_contract", "Create a contract after owner approval. Configure reviewed legal and recurring terms after creation.",
    contractDetails.extend({ requestId, confirmed: confirmation }), async ({ requestId, confirmed: _confirmed, ...values }, auth) => {
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const input = ContractSchema.parse({ ...values, clientId: key(values.clientId, "client") });
      return runMutation("create_contract", requestId, { actorId: actor.id, input }, async ({ tx }) => {
        const contract = await ContractService.createContract(input, null, tx);
        await auditConfiguration(tx, actor, "create_contract", contract.id, {}, input);
        return { id: contract.id, contractNumber: contract.contractNumber, url: new URL(`/contracts/${contract.id}`, base).href };
      });
    });

  writeTool("update_contract", "Update the contract record after approval. Use update_contract_invoice_terms for reviewed billing preferences and installment agreements.",
    z.object({ requestId, confirmed: confirmation, contractId: recordId,
      changes: contractDetails.omit({ clientId: true, currency: true, paymentTerms: true }).partial().strict() }),
    async ({ requestId, contractId, changes }, auth) => {
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const id = key(contractId, "contract");
      return runMutation("update_contract", requestId, { actorId: actor.id, id, changes }, async ({ tx }) => {
        const current = await tx.contract.findFirst({ where: { id, isArchived: false } });
        if (!current) throw new ConfigurationError("Choose an active contract.");
        const start = changes.startDate ?? dateKey(current.startDate);
        const end = changes.endDate === undefined ? dateKey(current.endDate) : changes.endDate;
        if (end && end < start) throw new ConfigurationError("Choose a contract end date on or after its start.");
        const contract = await ContractService.updateContract(id, changes, undefined, tx);
        await auditConfiguration(tx, actor, "update_contract", id, current, changes);
        return { id, contractNumber: contract.contractNumber, url: new URL(`/contracts/${id}`, base).href };
      });
    });

  writeTool("create_client", "Register a client in BillFlow after explicit approval of the company and billing details.",
    ClientSchema.extend({ requestId, confirmed: confirmation }), async ({ requestId, confirmed: _confirmed, ...input }, auth) => {
      const ownerId = auth.extra?.ownerId;
      if (typeof ownerId !== "string" || !ownerId) throw new ConfigurationError("A BillFlow owner connection is required.");
      const client = await runMutation("create_client", requestId, input, async ({ tx }) => {
        const email = input.email.trim().toLowerCase();
        const companyName = input.companyName.trim();
        if (companyName.length < 2) throw new BillFlowActionError("Enter the client’s company name.");
        const duplicates = await tx.client.findMany({ where: { companyName: { equals: companyName } }, select: { email: true } });
        if (duplicates.some((existing) => existing.email.toLowerCase() === email)) throw new BillFlowActionError("A client with that company name and email already exists.");
        const created = await ClientService.createClient({ ...input, email, companyName }, tx);
        await auditConfiguration(tx, { id: ownerId, source: "mcp" }, "create_client", created.id, {}, input);
        return { id: created.id, companyName: created.companyName, email: created.email };
      });
      return { ...client, url: url(base, "client", client.id) };
    });

  writeTool("create_invoice", "Save an editable draft and its PDF using the existing client, contract and issuer defaults. Review it before issuing or emailing separately.",
    InvoiceFields.extend({ requestId, confirmed: confirmation.optional() }), async ({ requestId, confirmed: _confirmed, ...input }) => {
      const data = InvoiceSchema.parse({ ...input, clientId: key(input.clientId, "client"), contractId: input.contractId ? key(input.contractId, "contract") : input.contractId });
      const invoice = await runMutation("create_invoice", requestId, data, async (transaction) => invoiceResult(await InvoiceService.createInvoice(data, { transaction })));
      return { ...invoice, url: url(base, "invoice", invoice.id) };
    });

  writeTool("update_invoice", "Update an editable draft and its PDF. Set changes.invoiceNumber to rename the draft reference. Supply only the changed fields. If items is present it replaces all line items.",
    z.object({ requestId, invoiceId: recordId, changes: invoicePatch, confirmed: confirmation.optional() }), async ({ requestId, invoiceId, changes }, auth) => {
      if (!Object.keys(changes).length) throw new BillFlowActionError("Provide at least one invoice field to change.");
      const id = key(invoiceId, "invoice");
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const invoice = await runMutation("update_invoice", requestId, { id, changes }, async (transaction) =>
        invoiceResult(await InvoiceService.updateDraft(id, changes, transaction, actor)));
      return { ...invoice, url: url(base, "invoice", invoice.id) };
    });

  writeTool("import_invoice", "Register an invoice that was already issued outside BillFlow. Use its original number, dates and amounts, and attach its PDF when available. Confirm the historical record before importing.",
    SaveInvoiceSchema.extend({ requestId, confirmed: confirmation, file: chatGptFile.optional() }),
    async ({ requestId, confirmed: _confirmed, file, ...values }, auth) => {
      const input = { ...values, clientId: key(values.clientId, "client"), contractId: values.contractId ? key(values.contractId, "contract") : values.contractId };
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const identity = { input, fileId: file?.file_id, actorId: actor.id };
      const replay = await db.mcpOperation.findUnique({ where: { id: operationId("import_invoice", requestId) } });
      if (replay) return operationResult(replay, requestHash(identity));
      const download = file && await downloadChatGptFile(file);
      return runMutation("import_invoice", requestId, identity, async (transaction) => {
        const invoice = await InvoiceService.saveInvoiceWithFile(input, download && {
          buffer: download.buffer, fileName: download.filename, mimeType: download.mimeType,
        }, { transaction });
        await auditConfiguration(transaction.tx, actor, "import_invoice", invoice.id, {}, { invoiceNumber: invoice.invoiceNumber });
        return { ...invoiceResult(invoice), url: url(base, "invoice", invoice.id) };
      });
    }, { file: true });

  writeTool("set_invoice_trash", "Move an unissued draft or cancelled invoice to Trash, or restore it, after explicit owner approval. Preserves the invoice number, PDF, and history.",
    z.object({ requestId, invoiceId: recordId, action: z.enum(["trash", "restore"]), confirmed: confirmation }),
    async ({ requestId, invoiceId, action }, auth) => {
      const id = key(invoiceId, "invoice");
      const actor = { id: ownerId(auth), source: "mcp" as const };
      return runMutation("set_invoice_trash", requestId, { id, action, actorId: actor.id }, async (transaction) => {
        const invoice = await InvoiceService.setInvoiceTrash(id, action === "trash", actor, transaction);
        return { id, invoiceNumber: invoice.invoiceNumber, status: invoice.status, inTrash: invoice.isArchived, url: url(base, "invoice", id) };
      });
    }, { destructive: true });

  writeTool("delete_invoice", "Move the previewed invoice to Trash after explicit owner approval. If approved, cancel its linked unpaid payment request in the same operation.",
    deletionApproval.extend({ invoiceId: recordId }), async ({ invoiceId, requestId, previewToken, cancelUnpaidRequests }, auth) => {
      const scope = { invoiceId: key(invoiceId, "invoice") };
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const approval = { previewToken, cancelUnpaidRequests };
      return runMutation("delete_invoice", requestId, { scope, approval, actorId: actor.id }, async (transaction) => {
        const { moved } = await InvoiceService.deleteInvoices(scope, approval, actor, transaction);
        return { ...deletionRecord(moved[0]), inTrash: true,
          cancelledPaymentRequestId: moved[0].cancelPaymentRequest ? moved[0].paymentRequest!.id : null };
      });
    }, { destructive: true });

  writeTool("bulk_delete_invoices", "Move all eligible invoices from the matching status preview to Trash together. Blocked invoices stay in place. Get explicit owner approval for the preview and any unpaid request cancellations before calling.",
    deletionApproval.extend({ statuses: deletionStatuses }), async ({ statuses, requestId, previewToken, cancelUnpaidRequests }, auth) => {
      const scope = { statuses: [...new Set(statuses)].sort() };
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const approval = { previewToken, cancelUnpaidRequests };
      return runMutation("bulk_delete_invoices", requestId, { scope, approval, actorId: actor.id }, async (transaction) => {
        const { moved, blocked } = await InvoiceService.deleteInvoices(scope, approval, actor, transaction);
        return { moved: moved.map((invoice) => ({ ...deletionRecord(invoice), inTrash: true,
          cancelledPaymentRequestId: invoice.cancelPaymentRequest ? invoice.paymentRequest!.id : null })), blocked: blocked.map(deletionRecord) };
      });
    }, { destructive: true });

  writeTool("restore_invoice", "Restore an invoice from Trash. Supply invoiceNumber if an archived draft needs a new provisional reference. Cancelled requests stay cancelled.",
    z.object({ requestId, invoiceId: recordId, confirmed: confirmation, invoiceNumber: InvoiceFields.shape.invoiceNumber }),
    async ({ invoiceId, requestId, invoiceNumber }, auth) => {
      const id = key(invoiceId, "invoice");
      const actor = { id: ownerId(auth), source: "mcp" as const };
      return runMutation("restore_invoice", requestId, { id, actorId: actor.id, ...(invoiceNumber && { invoiceNumber }) }, async (transaction) => {
        const invoice = await InvoiceService.setInvoiceTrash(id, false, actor, transaction, invoiceNumber);
        return { id, invoiceNumber: invoice.invoiceNumber, status: invoice.status, inTrash: invoice.isArchived, url: url(base, "invoice", id) };
      });
    });

  const confirmedInvoice = z.object({ requestId, invoiceId: recordId, confirmed: confirmation });
  writeTool("apply_invoice_correction", "Apply the previously previewed correction after explicit owner approval of its method, reason and payment treatment. Issuance is permanent. Email delivery requires separate approval.",
    z.object({ requestId, confirmed: confirmation, invoiceId: recordId, draftId: recordId, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      reason: z.string().trim().min(10).max(2000), method: z.enum(["Replacement", "CreditNoteAndReplacement"]) }),
    async ({ requestId, invoiceId, draftId, fingerprint, reason, method }, auth) => {
      const input = { originalId: key(invoiceId, "invoice"), draftId: key(draftId, "invoice") };
      const actorId = ownerId(auth);
      return runMutation("apply_invoice_correction", requestId, { input, actorId, fingerprint, reason, method }, async (transaction) => {
        const approval = await InvoiceCorrectionService.approve(input, actorId, reason, true, { fingerprint, tx: transaction.tx });
        const record = await InvoiceCorrectionService.issue(approval.id, method, transaction);
        return { id: record.id, originalId: record.originalId, creditNoteId: record.creditNoteId, replacementId: record.replacementId };
      });
    }, { destructive: true });

  writeTool("regenerate_draft_invoice_pdf", "Regenerate the current draft PDF after the user confirms the draft. The invoice stays in draft.",
    confirmedInvoice, async ({ requestId, invoiceId }) => {
      const id = key(invoiceId, "invoice");
      return runMutation("regenerate_draft_invoice_pdf", requestId, { id }, async (transaction) => {
        await InvoiceService.regeneratePdf(id, transaction);
        return { invoiceId: id, url: url(base, "invoice", id) };
      });
    });
  writeTool("issue_invoice", "Issue a compliant draft and permanently allocate its legal number after explicit confirmation.",
    confirmedInvoice, async ({ requestId, invoiceId }) => {
      const id = key(invoiceId, "invoice");
      return runMutation("issue_invoice", requestId, { id }, async (transaction) => ({
        ...invoiceResult(await InvoiceIssuanceService.issue(id, transaction)), url: url(base, "invoice", id),
      }));
    });
  for (const [tool, method] of [["create_replacement_invoice", "Replacement"], ["create_credit_note", "CreditNoteAndReplacement"]] as const) {
    writeTool(tool, method === "Replacement"
      ? "Issue an approved replacement for an unpaid invoice using the owner's dashboard approval reference."
      : "Issue the owner's approved credit note and linked replacement together, retaining the existing payment ledger.",
    z.object({ requestId, approvalId: recordId, confirmed: confirmation }), async ({ requestId, approvalId }) => {
      const record = await runMutation(tool, requestId, { approvalId }, (transaction) => InvoiceCorrectionService.issue(approvalId, method, transaction));
      return { id: record.id, originalId: record.originalId, creditNoteId: record.creditNoteId, replacementId: record.replacementId };
    });
  }

  writeTool("create_quote", "Generate a quotation PDF and store it under Quotes in the BillFlow document vault. A quote does not create an invoice. Confirm the client, dates, currency, and line items.",
    z.object({ requestId, clientId: recordId, issueDate: date, validUntil: date, currency, notes: z.string().max(5000).optional(), items: z.array(InvoiceItemSchema).min(1).max(100) }),
    async ({ requestId, ...input }) => {
      if (input.validUntil < input.issueDate) throw new BillFlowActionError("The quotation cannot expire before its issue date.");
      const quote = await runMutation("create_quote", requestId, input, async (transaction) => {
        const client = await activeClient(transaction, input.clientId);
        const company = await transaction.tx.companySettings.findFirst() || { companyName: "My Business" };
        const number = `DEVIS-${input.issueDate.replaceAll("-", "")}-${randomBytes(5).toString("hex").toUpperCase()}`;
        const items = input.items.map((item) => ({ ...item, taxRate: INVOICE_TAX_RATE, total: calculateItemTotal(item.quantity, item.unitPrice, item.discount) }));
        if (items.some(({ total }) => total < 0)) throw new BillFlowActionError("A quote discount exceeds its line amount.");
        const totals = calculateInvoiceTotals(items);
        if (!Number.isSafeInteger(Math.round(totals.total * 100))) throw new BillFlowActionError("The quote total is too large.");
        const pdf = await PdfService.generateInvoicePdf({ company, client, items, invoice: {
          id: number, invoiceNumber: number, issueDate: new Date(input.issueDate), dueDate: new Date(input.validUntil),
          currency: input.currency, taxRate: INVOICE_TAX_RATE, status: "Draft", notes: input.notes, ...totals,
        } }, "quote");
        const doc = await DocumentService.uploadDocument(pdf, `${number}.pdf`, "application/pdf", "Quote", { clientId: client.id }, transaction);
        return { id: `document:${doc.id}`, quoteNumber: number, currency: input.currency, total: totals.total, validUntil: input.validUntil };
      });
      return { ...quote, url: url(base, "document", key(quote.id, "document")) };
    });

  writeTool("prepare_installment_invoice", "Prepare a contractual installment draft using the existing client, issuer and payment defaults. Additional items need their own category, date and approval evidence. Use the existing draft if already prepared.",
    PrepareInstallmentFields.extend({ requestId, confirmed: confirmation }), async ({ requestId, confirmed: _confirmed, ...input }) => {
      const data = { ...input, contractId: key(input.contractId, "contract"), periodDay: dateKey(input.periodDay) };
      return runMutation("prepare_installment_invoice", requestId, data, async (transaction) => {
        const invoice = await InvoiceService.prepareInstallment(data, transaction);
        return { ...invoiceResult(invoice), url: url(base, "invoice", invoice.id) };
      });
    });

  writeTool("create_contract_payment_request", "Create a pro forma request for the contractual line of an existing installment draft using the contract’s payment-request terms. The PDF has a separate reference. Confirm before saving and share it separately if authorized.",
    z.object({ invoiceId: recordId, requestId, confirmed: confirmation }), async ({ invoiceId, requestId }, auth) => {
      const ownerId = auth.extra?.ownerId;
      if (typeof ownerId !== "string" || !ownerId) throw new ConfigurationError("A BillFlow owner connection is required.");
      const id = key(invoiceId, "invoice");
      return runMutation("create_contract_payment_request", requestId, { id, ownerId }, async (transaction) => {
        const request = await createContractPaymentRequest(id, { id: ownerId, source: "mcp" }, transaction);
        return paymentRequestResult(request);
      });
    });

  writeTool("record_contract_advance", "Register bank or payment evidence for money actually received against a contractual request. The draft stays unissued. Confirm the date, exact amount and unique receipt reference with the owner.",
    z.object({ paymentRequestId: recordId, receipt: ContractAdvanceReceiptFields, requestId, confirmed: confirmation }), async ({ paymentRequestId, receipt, requestId }, auth) => {
      const ownerId = auth.extra?.ownerId;
      if (typeof ownerId !== "string" || !ownerId) throw new ConfigurationError("A BillFlow owner connection is required.");
      const id = key(paymentRequestId, "paymentRequest");
      return runMutation("record_contract_advance", requestId, { id, receipt, ownerId }, async (transaction) => {
        const request = await recordContractAdvance(id, receipt, { id: ownerId, source: "mcp" }, transaction);
        return { ...paymentRequestResult(request), receiptDate: request.receipts.at(-1)?.receivedOn ?? null, url: url(base, "invoice", request.invoiceId) };
      });
    });

  writeTool("cancel_contract_payment_request", "Cancel an unpaid contractual payment request and release its installment reservation after explicit owner approval. Preserves the request reference, PDF and audit history.",
    z.object({ paymentRequestId: recordId, requestId, confirmed: confirmation }), async ({ paymentRequestId, requestId }, auth) => {
      const id = key(paymentRequestId, "paymentRequest");
      const actor = { id: ownerId(auth), source: "mcp" as const };
      return runMutation("cancel_contract_payment_request", requestId, { id, actorId: actor.id }, async (transaction) =>
        paymentRequestResult(await cancelContractPaymentRequest(id, actor, transaction)));
    }, { destructive: true });

  writeTool("review_historical_installment", "Record an evidence-backed classification of a historical invoice against its original installment, or confirm that it contains only supplementary charges. Leaves the source invoice and its payments intact.",
    HistoricalInstallmentFields.extend({ requestId, confirmed: confirmation }), async ({ invoiceId, requestId, confirmed: _confirmed, ...values }, auth) => {
      const id = auth.extra?.ownerId;
      if (typeof id !== "string" || !id) throw new ConfigurationError("A BillFlow owner connection is required.");
      const data = { ...values, invoiceId: key(invoiceId, "invoice") };
      return runMutation("review_historical_installment", requestId, { ...data, id },
        ({ tx }) => reviewHistoricalInstallment(tx, data, { id, source: "mcp" }));
    });

  writeTool("record_payment", "Register a payment already received against an invoice. Confirm the invoice, amount and currency, payment date, and method. This updates BillFlow’s ledger and does not charge the client.",
    PaymentSchema.extend({ requestId, currency, amount: z.number().finite().min(0.01), paymentDate: date }), async ({ requestId, currency, ...input }) => {
      const invoiceId = key(input.invoiceId, "invoice");
      const payment = await runMutation("record_payment", requestId, { ...input, currency, invoiceId }, async ({ tx }) => {
        const invoice = await tx.invoice.findUnique({ where: { id: invoiceId },
          include: { payments: true, correctionRoot: { include: { payments: true } } } });
        if (!invoice) throw new BillFlowActionError("Choose an active invoice before recording payment.");
        const payments = invoice.correctionRoot?.payments ?? invoice.payments;
        const paid = roundMoney(payments.reduce((sum, item) => sum + item.amount, 0));
        const saved = await PaymentService.recordPayment({ ...input, currency, invoiceId }, tx);
        const updated = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { status: true } });
        return { paymentId: saved.id, invoiceId, currency, amount: saved.amount, remainingBalance: roundMoney(invoice.total - paid - saved.amount), status: updated.status };
      });
      return { ...payment, url: url(base, "invoice", invoiceId) };
    });

  writeTool("correct_payment_date", "Correct a payment’s received date from bank evidence after owner approval. Reconciled advances and correction ledgers remain protected.",
    z.object({ requestId, confirmed: confirmation, paymentId: recordId, paymentDate: date, evidence: z.string().trim().min(10).max(2000) }),
    async ({ requestId, paymentId, paymentDate, evidence }, auth) => {
      const actor = { id: ownerId(auth), source: "mcp" as const };
      const id = key(paymentId, "payment");
      return runMutation("correct_payment_date", requestId, { id, paymentDate, evidence, actorId: actor.id }, async ({ tx }) => {
        const previous = await tx.payment.findUnique({ where: { id } });
        if (!previous) throw new BillFlowActionError("Choose an existing payment.");
        const payment = await PaymentService.updatePaymentDate(id, paymentDate, tx);
        await auditConfiguration(tx, actor, "correct_payment_date", id, { paymentDate: previous.paymentDate }, { paymentDate, evidence });
        return { payment, url: url(base, "invoice", payment.invoiceId) };
      });
    });

  writeTool("send_invoice", "Email the invoice PDF to the client’s saved billing address. Ask the user to confirm the invoice and the exact recipient before invoking. BillFlow checks the supplied email against the client record and prevents duplicate deliveries.",
    z.object({ invoiceId: recordId, recipientEmail: z.string().trim().email(), confirmed: confirmation }), async ({ invoiceId, recipientEmail }) => {
      const delivery = await sendInvoice(invoiceId, recipientEmail);
      return { ...delivery, url: url(base, "invoice", delivery.invoiceId) };
    }, { external: true });

  writeTool("upload_document", "Store a file attached in ChatGPT in the BillFlow document vault. Confirm its category and any client, contract, or invoice association. Supply a descriptive filename with an extension when the attachment lacks one.",
    z.object({ requestId, file: chatGptFile, name: z.string().trim().min(1).max(200).optional(), type: documentTypes.default("Other"),
      clientId: recordId.optional(), contractId: recordId.optional(), invoiceId: recordId.optional() }), async ({ requestId, file, ...input }) => {
      const identity = { ...input, fileId: file.file_id, fileName: file.file_name, mimeType: file.mime_type };
      const replay = await db.mcpOperation.findUnique({ where: { id: operationId("upload_document", requestId) } });
      const saved = replay ? operationResult<{ id: string; name: string; type: string; fileSize: number }>(replay, requestHash(identity)) :
        await uploadDocument(requestId, identity, file, input);
      return { ...saved, id: `document:${saved.id}`, url: url(base, "document", saved.id) };
    }, { external: true, file: true });
  registerConfigurationWrites(writeTool, requestId, confirmation);
}

async function uploadDocument(request: string, identity: unknown, file: z.infer<typeof chatGptFile>, input: {
  name?: string; type: string; clientId?: string; contractId?: string; invoiceId?: string;
}) {
  const download = await downloadChatGptFile(file, input.name);
  return runMutation("upload_document", request, identity, async (transaction) => {
    const { tx } = transaction;
    const invoice = input.invoiceId && await tx.invoice.findFirst({ where: { id: key(input.invoiceId, "invoice"), isArchived: false } });
    if (input.invoiceId && !invoice) throw new BillFlowActionError("Choose an active invoice for this document.");
    const contractId = input.contractId ? key(input.contractId, "contract") : invoice ? invoice.contractId : null;
    const contract = contractId && await tx.contract.findFirst({ where: { id: contractId, isArchived: false } });
    if (contractId && !contract) throw new BillFlowActionError("Choose an active contract for this document.");
    const clientId = input.clientId ? key(input.clientId, "client") : (invoice && invoice.clientId) || (contract && contract.clientId) || null;
    if ((invoice && (invoice.clientId !== clientId || (input.contractId && invoice.contractId !== contractId))) ||
        (contract && contract.clientId !== clientId)) throw new BillFlowActionError("The selected invoice, contract and client must belong together.");
    if (clientId) await activeClient(transaction, clientId);
    const doc = await DocumentService.uploadDocument(download.buffer, download.filename, download.mimeType, input.type,
      { clientId, contractId, invoiceId: (invoice && invoice.id) || null }, transaction);
    return { id: doc.id, name: doc.name, type: doc.type, fileSize: doc.fileSize };
  });
}
