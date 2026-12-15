import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import db from "@/lib/db";
import {
  FRANCHISE_CGI, FRANCHISE_CIBS, frenchPenaltyPeriod, frenchPaymentConditions, invoiceVatLegend,
  normalizeBillingPhone, validSiren, validSiret,
} from "@/lib/invoice-compliance";
import { readFullInvoicePdf } from "@/lib/mcp/document-text";
import { auditInvoiceRecords } from "@/services/invoice-audit.service";
import { InvoiceCorrectionService } from "@/services/invoice-correction.service";
import { InvoiceIssuanceService } from "@/services/invoice-issuance.service";
import { InvoiceService } from "@/services/invoice.service";
import { PaymentService } from "@/services/payment.service";
import { RecurringBillingService } from "@/services/recurring.service";
import { ReportService } from "@/services/report.service";
import { StorageService } from "@/services/storage.service";
import { DocumentService } from "@/services/document.service";
import { getSession } from "@/lib/auth";
import { POST as apiCreate } from "@/app/api/invoices/route";
import { PATCH as apiPatch } from "@/app/api/invoices/[id]/route";
import { GET as apiDraftCompliance, POST as apiIssue } from "@/app/api/invoices/[id]/issue/route";
import type { InvoiceInput } from "@/schemas";

vi.mock("@/lib/auth", () => ({ getSession: vi.fn() }));

const clock = (day: string) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(day + "T12:00:00Z"));
};
afterEach(() => vi.useRealTimers());

const frenchIssuer = {
  companyName: "Example studio", legalName: "Hassen Ben Hadj Hassen", legalForm: "EI", country: "France", businessSize: "Micro",
  address: "49 Boulevard Valbenoite", postalCode: "42100", city: "Saint-Étienne", siren: "106003296", siret: "10600329600014", earlyDiscount: "néant",
  paymentMethod: "BankTransfer",
};

async function setup(scenario: "ALIZEE" | "General" = "General") {
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const identifier = (base: string, validate: (value: string) => boolean) => Array.from({ length: 10 }, (_, digit) => base + digit).find(validate)!;
  const siren = scenario === "ALIZEE" ? frenchIssuer.siren : identifier(String(parseInt(suffix, 16)).slice(-8).padStart(8, "1"), validSiren);
  const siret = scenario === "ALIZEE" ? frenchIssuer.siret : identifier(siren + "0001", validSiret);
  const issuer = await db.invoiceIssuer.create({
    data: {
      ...frenchIssuer, siren, siret, sequencePrefix: `TEST-${suffix}`, cutoverApprovedAt: new Date("2026-07-01"),
    },
  });
  const client = await db.client.create({ data: {
    companyName: scenario === "ALIZEE" ? "ALIZEE WEB" : "Example Client " + suffix, customerType: "Business",
    email: suffix.toLowerCase() + "@example.test", address: "1 rue de l’Exemple", country: "France", city: "Paris", postalCode: "75001",
    phone: scenario === "ALIZEE" ? "+ +33 6 12 34 56 78" : "0033 (0)6 12 34 56 78",
  } });
  const contract = await db.contract.create({ data: {
    contractNumber: scenario === "ALIZEE" ? "CTR-2026-616" : "CTR-TEST-" + suffix, clientId: client.id,
    title: "Website services", issuerId: issuer.id, startDate: new Date("2026-11-15"), paymentTerms: 7, amount: 500,
    vatTreatment: "Franchise",
  } });
  const data: InvoiceInput = {
    clientId: client.id, contractId: contract.id, issuerId: issuer.id, currency: "EUR", issueDate: "2026-12-15", dueDate: "2026-12-22",
    operationType: "Services", billingPeriodStart: "2026-11-15", billingPeriodEnd: "2026-12-14",
    serviceDate: scenario === "ALIZEE" ? undefined : "2026-12-14",
    purchaseOrderRequired: false, items: [{
      description: scenario === "ALIZEE" ? "Solde restant de 50 % des prestations de programmation et de conseil informatique – Décembre 2026" : "Website maintenance · test fixture",
      quantity: 1, unitPrice: 500, taxRate: 0,
    }],
  };
  return { issuer, client, contract, data };
}

async function originalPdf(invoiceId: string) {
  const invoice = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  const doc = await db.document.findFirstOrThrow({ where: { invoiceId, fileUrl: invoice.pdfUrl! } });
  const buffer = await StorageService.getFileBuffer(doc.storagePath);
  return { doc, buffer, hash: createHash("sha256").update(buffer).digest("hex") };
}

describe("French invoice rules", () => {
  it("checks registration checksums, phone format, date-sensitive VAT and expiring rate periods", () => {
    expect(validSiren(frenchIssuer.siren)).toBe(true);
    expect(validSiret(frenchIssuer.siret)).toBe(true);
    expect(validSiret("10600329600015")).toBe(false);
    expect(normalizeBillingPhone("0033 (0)6 12 34 56 78", "France")).toBe("+33 6 12 34 56 78");
    expect(normalizeBillingPhone("+ +33 6 12 34 56 78", "France")).toBe("+33 6 12 34 56 78");
    const base = { currency: "EUR", vatTreatment: "Franchise", dueDate: "2026-12-22", subtotal: 500, total: 500, taxAmount: 0 };
    expect(invoiceVatLegend({ ...base, issueDate: "2026-08-31" })).toBe(FRANCHISE_CGI);
    expect(invoiceVatLegend({ ...base, issueDate: "2026-09-01" })).toBe(FRANCHISE_CIBS);
    const date = "2026-12-15";
    const penalty = frenchPenaltyPeriod(date, []);
    expect(frenchPaymentConditions({ ...base, issueDate: date }, frenchIssuer, penalty)).toMatchObject({ rate: 12.4, minimum: 8.25 });
    expect(frenchPenaltyPeriod("2027-01-01", [])).toBeUndefined();
  });

  it("corrects the ALIZEE acceptance fixture and renders a draft without consuming a number", async () => {
    clock("2026-12-14");
    const { data, issuer } = await setup("ALIZEE");
    const draft = await InvoiceService.createInvoice({
      ...data, issuerId: null, contractId: null, billingPeriodStart: null, billingPeriodEnd: null,
      invoiceNumber: "F20261215-ALIZEE", vatNotice: "exemption",
    });
    expect((await InvoiceService.draftFindings(draft.id)).map(({ code }) => code)).toContain("issuer_unknown");
    const saved = await InvoiceService.updateDraft(draft.id, { issuerId: issuer.id, contractId: data.contractId });
    const { buffer } = await originalPdf(draft.id);
    const { text } = await readFullInvoicePdf(buffer);
    expect(text).toContain("BROUILLON DE FACTURE");
    expect(text.replace(/\s+/g, " ")).toContain("Hassen Ben Hadj Hassen EI");
    expect(text).toContain("10600329600014");
    expect(text.replace(/\s+/g, " ")).toContain(FRANCHISE_CIBS);
    expect(text).toContain("12,40 %");
    expect(text).toContain("40 €");
    expect(text).toContain("+33 6 12 34 56 78");
    expect(text).toContain("CTR-2026-616");
    expect(saved).toMatchObject({ status: "Draft", invoiceNumber: "F20261215-ALIZEE", total: 500, taxAmount: 0, sequenceNumber: null });
    expect(saved.issueDate.toISOString().slice(0, 10)).toBe("2026-12-15");
    expect(saved.dueDate.toISOString().slice(0, 10)).toBe("2026-12-22");
    expect(saved.items[0].description).toBe(data.items[0].description);
    expect((await InvoiceService.draftFindings(draft.id)).map(({ code }) => code)).toContain("service_date");
    await expect(InvoiceIssuanceService.issue(draft.id)).rejects.toThrow("actual day of issuance");
    await db.invoice.update({ where: { id: draft.id }, data: { status: "Cancelled" } });
    await expect(InvoiceService.regeneratePdf(draft.id)).rejects.toThrow("active draft");
    expect((await originalPdf(draft.id)).doc.id).toBe((await db.document.findFirstOrThrow({ where: { invoiceId: draft.id, isArchived: false } })).id);
  });

  it("allocates consecutive numbers under concurrent issuance and keeps the original PDF and parties", async () => {
    clock("2026-12-15");
    const { data, issuer, client } = await setup();
    const a = await InvoiceService.createInvoice(data);
    const b = await InvoiceService.createInvoice({ ...data, latePenaltyRate: 1 });
    await expect(InvoiceIssuanceService.issue(b.id)).rejects.toThrow("minimum");
    await InvoiceService.updateDraft(b.id, { latePenaltyRate: null });
    const issued = await Promise.all([InvoiceIssuanceService.issue(a.id), InvoiceIssuanceService.issue(b.id), InvoiceIssuanceService.issue(a.id)]);
    expect(issued[0].invoiceNumber).toBe(issued[2].invoiceNumber);
    expect(issued.slice(0, 2).map(({ sequenceNumber }) => sequenceNumber).sort()).toEqual([1, 2]);
    const original = await originalPdf(a.id);
    expect(issued[0].pdfSha256).toBe(original.hash);
    await db.client.update({ where: { id: client.id }, data: { address: "Updated client address" } });
    await db.invoiceIssuer.update({ where: { id: issuer.id }, data: { address: "Updated issuer address" } });
    await expect(InvoiceService.regeneratePdf(a.id)).rejects.toThrow("active draft");
    await expect(InvoiceService.updateDraft(a.id, { notes: "Changed after issue" })).rejects.toThrow("active draft");
    await expect(InvoiceService.attachInvoicePdf(a.id, { buffer: original.buffer, fileName: "replacement.pdf", mimeType: "application/pdf" })).rejects.toThrow("active draft");
    await expect(DocumentService.deleteDocument(original.doc.id)).rejects.toThrow("retained");
    expect((await originalPdf(a.id)).hash).toBe(original.hash);
    const row = await db.invoice.findUniqueOrThrow({ where: { id: a.id }, include: { client: true, issuer: true, items: true, contract: true } });
    expect(JSON.parse(row.legalSnapshot!).pdf.client.address).toBe("1 rue de l’Exemple");
    const [audit] = await auditInvoiceRecords([row], [original.doc], [row.issuer!]);
    expect(audit).toMatchObject({ pdfInspected: true, classification: "Compliant" });
    const [missing] = await auditInvoiceRecords([{ ...row, pdfUrl: null }], []);
    expect(missing).toMatchObject({ pdfInspected: false, classification: "Historical information unavailable" });
    const [mismatch] = await auditInvoiceRecords([{ ...row, invoiceNumber: "DATABASE-NUMBER" }], [original.doc]);
    expect(mismatch.findings).toContainEqual(expect.objectContaining({ code: "number_mismatch" }));
    const [legacyDeadline] = await auditInvoiceRecords([{ ...row, legalSnapshot: null, dueDate: new Date("2026-12-30") }], [original.doc]);
    expect(legacyDeadline.findings).toContainEqual(expect.objectContaining({ code: "pdf_due_date" }));
  }, 30_000);

  it("supports standard VAT and separate discount amounts and rejects unsupported advance dates", async () => {
    clock("2026-12-15");
    const { data, issuer } = await setup();
    const key = String((12 + 3 * (Number(issuer.siren) % 97)) % 97).padStart(2, "0");
    await db.invoiceIssuer.update({ where: { id: issuer.id }, data: { vatNumber: "FR" + key + issuer.siren } });
    const draft = await InvoiceService.createInvoice({
      ...data, vatTreatment: "Standard", advancePaymentDate: "2026-12-14", billingPeriodStart: null, billingPeriodEnd: null,
      items: [{ description: "Advance payment", quantity: 2, unitPrice: 200, discount: 50, taxRate: 20 }],
    });
    expect(await InvoiceService.draftFindings(draft.id)).toEqual(expect.arrayContaining([expect.objectContaining({ code: "advance_mode" })]));
    await expect(InvoiceIssuanceService.issue(draft.id)).rejects.toThrow("actual receipt");
    await InvoiceService.updateDraft(draft.id, {
      advancePaymentDate: null, serviceDate: "2026-12-14",
      items: [{ description: "Delivered consulting services", quantity: 2, unitPrice: 200, discount: 50, taxRate: 20 }],
    });
    const issued = await InvoiceIssuanceService.issue(draft.id);
    expect(issued).toMatchObject({ subtotal: 350, taxAmount: 70, total: 420 });
    const { text } = await readFullInvoicePdf((await originalPdf(issued.id)).buffer);
    expect(text).toContain("Remise HT");
    expect(text).toContain("Date de prestation");
    expect(text).toContain("TVA 20 %");
  });

  it("uses the same validation, permission checks and idempotency through the JSON API", async () => {
    clock("2026-12-15");
    const { data } = await setup();
    const request = (method: string, value: unknown, key = randomUUID()) => new Request("https://billflow.example/api/invoices", {
      method, headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(value),
    });
    vi.mocked(getSession).mockResolvedValue(null);
    expect((await apiCreate(request("POST", data))).status).toBe(401);
    vi.mocked(getSession).mockResolvedValue({ id: "invoice-api-test", name: "Test owner", email: "owner@example.test" });
    const created = await apiCreate(request("POST", { ...data, serviceDate: null, billingPeriodStart: null, billingPeriodEnd: null }));
    expect(created.status).toBe(200);
    const { id } = await created.json();
    const context = { params: Promise.resolve({ id }) };
    const preview = await apiDraftCompliance(new Request("https://billflow.example/api/invoices"), context);
    const failed = await apiIssue(request("POST", { confirmed: true }), context);
    expect(failed.status).toBe(422);
    const { findings } = await preview.json();
    expect(await failed.json()).toEqual({ findings });
    expect(findings).toContainEqual(expect.objectContaining({ code: "service_date" }));
    expect((await apiPatch(request("PATCH", { serviceDate: "2026-12-14" }), context)).status).toBe(200);
    const issueKey = randomUUID();
    const issued = await apiIssue(request("POST", { confirmed: true }, issueKey), context);
    expect(issued.status).toBe(200);
    const result = await issued.json();
    expect(result).toMatchObject({ id, status: "Issued" });
    expect(await (await apiIssue(request("POST", { confirmed: true }, issueKey), context)).json()).toEqual(result);
    expect((await apiPatch(request("PATCH", { notes: "Changed after issue" }), context)).status).toBe(409);
  });

  it("creates one recurring draft per period, with seven-day payment terms", async () => {
    clock("2026-12-15");
    const { contract } = await setup();
    const recurring = await db.recurringBilling.create({ data: { contractId: contract.id, nextInvoiceDate: new Date("2026-12-01"), amount: 500 } });
    const results = await Promise.all([RecurringBillingService.generateInvoice(recurring.id), RecurringBillingService.generateInvoice(recurring.id)]);
    expect(results.filter(({ generated }) => generated)).toHaveLength(1);
    const generated = await db.invoice.findUniqueOrThrow({ where: { id: results.find(({ generated }) => generated)!.invoiceId } });
    expect(generated).toMatchObject({ issuerId: contract.issuerId, status: "Draft", vatTreatment: "Franchise", sequenceNumber: null });
    expect(generated.dueDate.getTime() - generated.issueDate.getTime()).toBe(7 * 86400_000);
  }, 30_000);

  it.each([0, 200, 500])("corrects a sale with €%s already received without rewriting payments or accounting totals", async (amount) => {
    clock("2026-12-15");
    const { data, issuer } = await setup();
    const original = await InvoiceIssuanceService.issue((await InvoiceService.createInvoice(data)).id);
    const payment = amount ? await PaymentService.recordPayment({ invoiceId: original.id, amount, paymentDate: "2026-12-15", paymentMethod: "BankTransfer" }) : null;
    const evidence = await originalPdf(original.id);
    clock("2026-12-16");
    const draft = await InvoiceService.createInvoice({ ...data, issueDate: "2026-12-16", dueDate: "2026-12-23" });
    const before = await ReportService.getFinancialReports();
    const csv = await ReportService.exportInvoicesToCsv();
    const preview = await InvoiceCorrectionService.preview({ originalId: original.id, draftId: draft.id });
    expect(preview).toMatchObject({ paid: amount, outstanding: 500 - amount, method: amount ? "CreditNoteAndReplacement" : "Replacement" });
    await expect(InvoiceCorrectionService.approve({ originalId: original.id, draftId: draft.id }, "reviewer", "Legal address correction", false)).rejects.toThrow("Confirm");
    const approval = await InvoiceCorrectionService.approve({ originalId: original.id, draftId: draft.id }, "reviewer", "Legal address correction", true);
    const correction = await InvoiceCorrectionService.issue(approval.id);
    expect(await InvoiceCorrectionService.issue(approval.id)).toEqual(correction);
    expect(Boolean(correction.creditNoteId)).toBe(amount > 0);
    const replacement = await InvoiceService.getInvoiceById(draft.id);
    expect(replacement).toMatchObject({ remainingBalance: 500 - amount, amountPaid: amount, kind: "Replacement" });
    const { text } = await readFullInvoicePdf((await originalPdf(draft.id)).buffer);
    expect(text.replace(/\s+/g, " ")).toContain(amount ? "après émission d’un avoir intégral" : "Annule et remplace la facture");
    expect(text).toContain(original.invoiceNumber);
    expect((await originalPdf(original.id)).hash).toBe(evidence.hash);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: original.id } })).invoiceNumber).toBe(original.invoiceNumber);
    if (payment) expect(await db.payment.findUnique({ where: { id: payment.id } })).toEqual(payment);
    if (correction.creditNoteId) {
      expect(await db.invoice.findUnique({ where: { id: correction.creditNoteId } })).toMatchObject({ kind: "CreditNote", total: -500, sequenceNumber: 2 });
      expect(await db.payment.count({ where: { invoiceId: correction.creditNoteId } })).toBe(0);
    }
    expect(await ReportService.getFinancialReports()).toEqual(before);
    const csvAfter = await ReportService.exportInvoicesToCsv();
    const amounts = (report: string) => report.split("\n").map((line) => line.slice(0, line.lastIndexOf(","))).sort();
    expect(amounts(csvAfter)).toEqual(amounts(csv));
    expect((await db.invoiceIssuer.findUniqueOrThrow({ where: { id: issuer.id } })).sequenceNumber).toBe(amount ? 3 : 2);
  }, 30_000);
});
