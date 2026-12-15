import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db from "@/lib/db";
import { recurringPeriod, RecurringTermsSchema } from "@/lib/contract-billing";
import { pendingAdvanceReceipts } from "@/lib/invoice-accounting";
import { getInstallmentPlan, reviewHistoricalInstallment } from "@/services/contract-billing.service";
import { InvoiceIssuanceService } from "@/services/invoice-issuance.service";
import { InvoiceService } from "@/services/invoice.service";
import { createContractPaymentRequest, paymentRequestPdf, recordContractAdvance } from "@/services/payment-request.service";
import { readFullInvoicePdf } from "@/lib/mcp/document-text";
import { InvoiceSchema } from "@/schemas";
import { validSiren, validSiret } from "@/lib/invoice-compliance";

const actor = { id: "owner-fixture", source: "dashboard" as const };
const approved = "Written client approval and supporting agreement on file.";
const standardTerms = {
  frequency: "Monthly", effectiveFrom: "2026-12-01", amount: 1000, installments: [
    { offsetDays: 0, amount: 500 }, { offsetDays: 14, percentage: 50 },
  ],
  billingMode: "RecurringAdvance", allowPaymentRequests: true, requireServiceApproval: true, allowAdditionalCharges: true,
  contractEvidence: approved, advanceEligibilityEvidence: "Fixed service coverage available from the period start; signed advance billing and French B2B review.",
};

async function fixture(mode = "RecurringAdvance", vatTreatment = "Franchise") {
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const withCheckDigit = (prefix: string, valid: (number: string) => boolean) =>
    Array.from({ length: 10 }, (_, digit) => prefix + digit).find(valid)!;
  const siren = withCheckDigit(String(20_000_000 + parseInt(suffix, 16) % 70_000_000), validSiren);
  const siret = withCheckDigit(siren + "0001", validSiret);
  const client = await db.client.create({ data: {
    companyName: `Contract billing test ${suffix}`, email: `${suffix}@example.test`, country: "France", customerType: "Business",
    address: "12 rue du Test", city: "Paris", postalCode: "75001", purchaseOrderRequired: false,
  } });
  const issuer = await db.invoiceIssuer.create({ data: {
    companyName: "Test Issuer EI", legalName: "Test Issuer EI", legalForm: "EI", businessSize: "Micro",
    country: "France", address: "14 rue du Test", city: "Paris", postalCode: "75001", siren, siret,
    iban: "FR7630000000000000000000001", earlyDiscount: "néant", paymentMethod: "BankTransfer", defaultVatTreatment: vatTreatment,
    vatNumber: vatTreatment === "Standard" ? "FR00" + siren : undefined,
    sequencePrefix: `RECUR-${suffix}`, cutoverApprovedAt: new Date("2026-12-01"),
  } });
  const contract = await db.contract.create({ data: {
    clientId: client.id, issuerId: issuer.id, title: "Programming and consulting", contractNumber: `CTR-${suffix}`,
    startDate: new Date("2026-12-01"), amount: 1000, paymentTerms: 7, vatTreatment, invoiceTaxRate: vatTreatment === "Standard" ? 20 : 0,
    recurringInvoiceTerms: RecurringTermsSchema.parse({ ...standardTerms, billingMode: mode,
      advanceEligibilityEvidence: mode === "Completed" ? undefined : standardTerms.advanceEligibilityEvidence }),
  } });
  return { client, issuer, contract };
}

function line(unitPrice: number, billingCategory: "SoftwareReimbursement" | "AdditionalService" | "ExpenseReimbursement", taxRate = 0) {
  return { description: billingCategory, unitPrice, billingCategory, taxRate, quantity: 1, performanceDate: "2026-12-01", approvalEvidence: approved };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("contract installment billing", () => {
  it("calculates canonical calendar, weekly and custom periods", () => {
    const terms = RecurringTermsSchema.parse(standardTerms);
    expect(recurringPeriod(terms, "2027-02-27")).toMatchObject({
      start: "2027-02-01", end: "2027-02-28", installments: [{ date: "2027-02-01", amount: 500 }, { date: "2027-02-15", amount: 500 }],
    });
    expect(recurringPeriod({ ...terms, frequency: "Quarterly" }, "2027-02-27")).toMatchObject({ start: "2026-12-01", end: "2027-02-28" });
    expect(recurringPeriod({ ...terms, frequency: "Yearly" }, "2027-02-27")).toMatchObject({ start: "2026-12-01", end: "2027-11-30" });
    const monthEnd = RecurringTermsSchema.parse({ ...terms, installments: [{ offsetDays: 30, clampToPeriodEnd: true, amount: 1000 }] });
    expect(recurringPeriod(monthEnd, "2027-02-27")?.installments[0].date).toBe("2027-02-28");
    const weekly = RecurringTermsSchema.parse({ ...terms, frequency: "Weekly", installments: [{ offsetDays: 0, amount: 1000 }] });
    expect(recurringPeriod(weekly, "2026-12-08")).toMatchObject({ start: "2026-12-08", end: "2026-12-14" });
    expect(recurringPeriod({ ...weekly, frequency: "Custom", periodDays: 10 }, "2026-12-20")).toMatchObject({ start: "2026-12-11", end: "2026-12-20" });
    expect(RecurringTermsSchema.safeParse({ ...terms, advanceEligibilityEvidence: undefined }).success).toBe(false);
  });

  it("reads draft readiness and its installment plan concurrently while a SQLite writer is active", async () => {
    const { contract } = await fixture();
    const periodDay = "2026-12-01";
    const draft = await InvoiceService.prepareInstallment({
      contractId: contract.id, periodDay, slot: 1, changes: { serviceApprovalEvidence: approved },
    });
    const writer = new DatabaseSync(process.env.DATABASE_URL!.slice("file:".length));
    try {
      writer.exec("BEGIN IMMEDIATE");
      writer.prepare('UPDATE "Contract" SET "paymentTerms" = ? WHERE "id" = ?').run(14, contract.id);
      const [findings, plan] = await Promise.all([
        InvoiceService.draftFindings(draft.id),
        getInstallmentPlan(contract.id, periodDay),
      ]);
      expect(findings).toEqual([]);
      expect(plan).toMatchObject({ paymentTerms: 7, remaining: 1000 });
    } finally {
      writer.close();
    }
    expect(await db.invoice.findUnique({ where: { id: draft.id } })).toMatchObject({ status: "Draft", issuedAt: null });
  });

  it("allows a trashed installment draft to be replaced and prevents restoring competing drafts", async () => {
    const { contract } = await fixture();
    const input = { contractId: contract.id, periodDay: "2026-12-01", slot: 1 };
    const original = await InvoiceService.prepareInstallment(input);
    await InvoiceService.setInvoiceTrash(original.id, true, actor);
    const replacement = await InvoiceService.prepareInstallment(input);
    expect(replacement.id).not.toBe(original.id);
    await expect(InvoiceService.setInvoiceTrash(original.id, false, actor)).rejects.toThrow("An active draft already exists");
    await InvoiceService.setInvoiceTrash(replacement.id, true, actor);
    await expect(InvoiceService.setInvoiceTrash(original.id, false, actor)).resolves.toMatchObject({ isArchived: false });
  });

  it("issues €600 and €500 against the two €500 defaults with no fabricated receipts", async () => {
    const { contract, issuer } = await fixture();
    const first = await InvoiceService.prepareInstallment({ contractId: contract.id, periodDay: "2026-12-01", slot: 1,
      changes: { serviceApprovalEvidence: approved }, additionalItems: [line(100, "SoftwareReimbursement")] });
    expect(first).toMatchObject({ total: 600, taxAmount: 0, advancePaymentDate: null, serviceDate: null });
    expect(await InvoiceService.draftFindings(first.id)).toEqual([]);
    const issued = await InvoiceIssuanceService.issue(first.id);
    expect(issued.invoiceNumber).toBe(`${issuer.sequencePrefix}-000001`);
    expect(await getInstallmentPlan(contract.id, "2026-12-01")).toMatchObject({ installmentInvoiced: 500, supplementaryInvoiced: 100, remaining: 500 });
    vi.setSystemTime(new Date("2026-12-15T10:00:00Z"));
    const input = { contractId: contract.id, periodDay: "2026-12-15", slot: 2 };
    const second = await InvoiceService.prepareInstallment(input);
    expect((await InvoiceService.prepareInstallment(input)).id).toBe(second.id);
    const findings = await InvoiceService.draftFindings(second.id);
    expect(findings.map(({ code }) => code)).toContain("service_approval");
    await expect(InvoiceIssuanceService.issue(second.id)).rejects.toMatchObject({ findings });
    await InvoiceService.updateDraft(second.id, { serviceApprovalEvidence: approved });
    const final = await InvoiceIssuanceService.issue(second.id);
    expect(final).toMatchObject({ total: 500, invoiceNumber: `${issuer.sequencePrefix}-000002`, sentAt: null, paymentDate: null });
    expect(final.dueDate.toISOString().slice(0, 10)).toBe("2026-12-22");
    expect(await getInstallmentPlan(contract.id, "2026-12-15")).toMatchObject({ scheduledTotal: 1000, installmentInvoiced: 1000, supplementaryInvoiced: 100, remaining: 0 });
    expect(await db.payment.count({ where: { invoice: { contractId: contract.id } } })).toBe(0);
    expect((await db.invoice.aggregate({ where: { contractId: contract.id, status: "Issued" }, _sum: { total: true } }))._sum.total).toBe(1100);
    await expect(InvoiceService.updateDraft(final.id, { notes: "Attempted edit" })).rejects.toThrow("active draft");
    const duplicate = await InvoiceService.createInvoice(InvoiceSchema.parse({
      clientId: contract.clientId, contractId: contract.id, issueDate: "2026-12-15", installmentSlot: 2,
      billingPeriodStart: "2026-12-01", billingPeriodEnd: "2026-12-31", serviceApprovalEvidence: approved,
      items: [{ description: "Duplicate installment", quantity: 1, unitPrice: 500, billingCategory: "Installment" }],
    }));
    expect(await InvoiceService.draftFindings(duplicate.id)).toEqual(expect.arrayContaining([expect.objectContaining({ code: "duplicate_installment" })]));
    await expect(InvoiceIssuanceService.issue(duplicate.id)).rejects.toThrow(/already been billed/);
  });

  it("supports partial billing, explicit discounts, and standalone supplementary charges at distinct VAT rates", async () => {
    const { contract } = await fixture("RecurringAdvance", "Standard");
    const prepare = (slot: number) => InvoiceService.prepareInstallment({ contractId: contract.id, periodDay: "2026-12-01", slot,
      changes: { serviceApprovalEvidence: approved } });
    const first = await prepare(1);
    await InvoiceService.updateDraft(first.id, {
      installmentTreatment: "Partial", installmentEvidence: approved,
      items: [{ description: "Partial December services", unitPrice: 200, quantity: 1, billingCategory: "Installment" },
        line(250, "AdditionalService", 20), line(100, "SoftwareReimbursement", 5.5)],
    });
    expect(await InvoiceIssuanceService.issue(first.id)).toMatchObject({ subtotal: 550, taxAmount: 95.5, total: 645.5 });
    expect(await getInstallmentPlan(contract.id, "2026-12-01")).toMatchObject({ remaining: 800, supplementaryInvoiced: 350 });
    const balance = await prepare(1);
    expect(balance.items[0].unitPrice).toBe(300);
    await InvoiceService.updateDraft(balance.id, { installmentTreatment: "Adjustment", installmentEvidence: approved,
      items: [{ description: "December balance with agreed discount", unitPrice: 300, quantity: 1, discount: 50, billingCategory: "Installment" }] });
    expect(await InvoiceIssuanceService.issue(balance.id)).toMatchObject({ subtotal: 250, taxAmount: 50, total: 300 });
    const extra = await InvoiceService.createInvoice(InvoiceSchema.parse({
      clientId: contract.clientId, contractId: contract.id, issueDate: "2026-12-01", billingMode: "Completed",
      billingPeriodStart: "2026-12-01", billingPeriodEnd: "2026-12-31", items: [line(250, "ExpenseReimbursement", 10)],
    }));
    expect(await InvoiceIssuanceService.issue(extra.id)).toMatchObject({ subtotal: 250, taxAmount: 25, total: 275 });
    expect(await getInstallmentPlan(contract.id, "2026-12-01")).toMatchObject({ installmentInvoiced: 450, supplementaryInvoiced: 600, remaining: 500 });
    vi.setSystemTime(new Date("2026-12-16T10:00:00Z"));
    const adjusted = await InvoiceService.prepareInstallment({ contractId: contract.id, periodDay: "2026-12-15", slot: 2,
      changes: { issueDate: "2026-12-15", serviceApprovalEvidence: approved } });
    await InvoiceService.updateDraft(adjusted.id, { issueDate: "2026-12-16", installmentTreatment: "Adjustment", installmentEvidence: approved,
      items: [{ description: "Agreed December installment", quantity: 1, unitPrice: 750, billingCategory: "Installment" }] });
    expect(await InvoiceService.draftFindings(adjusted.id)).toEqual([expect.objectContaining({ code: "installment_deviation", severity: "Warning" })]);
    expect(await InvoiceIssuanceService.issue(adjusted.id)).toMatchObject({ subtotal: 750, taxAmount: 150, dueDate: new Date("2026-12-23") });
    expect(await getInstallmentPlan(contract.id, "2026-12-15")).toMatchObject({ scheduledTotal: 1000, installmentInvoiced: 1200, remaining: 0 });
  });

  it("reviews the historic €600 split, requests the second €500, and reconciles only the receipt that occurred", async () => {
    vi.setSystemTime(new Date("2026-12-15T10:00:00Z"));
    const { client, contract, issuer } = await fixture("Completed");
    const historical = await db.invoice.create({ data: { clientId: client.id, contractId: contract.id, status: "Sent", subtotal: 600, total: 600,
      invoiceNumber: `HIST-${contract.contractNumber}`, issueDate: new Date("2026-12-01"), dueDate: new Date("2026-12-08"),
      billingPeriodStart: new Date("2026-12-01"), billingPeriodEnd: new Date("2026-12-31") } });
    const priority = await InvoiceService.prepareInstallment({ contractId: contract.id, periodDay: "2026-12-15", slot: 2 });
    const blockers = await InvoiceService.draftFindings(priority.id);
    expect(blockers).toEqual(expect.arrayContaining(["service_date", "historical_installment_review"]
      .map((code) => expect.objectContaining({ code }))));
    await expect(InvoiceIssuanceService.issue(priority.id)).rejects.toMatchObject({ findings: blockers });
    await db.$transaction((tx) => reviewHistoricalInstallment(tx, { invoiceId: historical.id, periodDay: "2026-12-15", slot: 1, amount: 500, evidence: approved }, actor));
    expect(await db.invoice.findUnique({ where: { id: historical.id } })).toEqual(historical);
    const request = await createContractPaymentRequest(priority.id, actor);
    await expect(InvoiceService.setInvoiceTrash(priority.id, true, actor)).rejects.toThrow("linked contractual payment request");
    expect((await createContractPaymentRequest(priority.id, actor)).id).toBe(request.id);
    const pdf = await paymentRequestPdf(request.id);
    const contents = await readFullInvoicePdf(Buffer.from(pdf.pdf));
    expect(contents.text).toMatch(/Demande de versement contractuel/i);
    expect(contents.text).toContain(contract.contractNumber);
    expect(contents.text).toMatch(/500,00/);
    expect(request.reference).toMatch(/^DP-20261215-/);
    expect(await db.invoiceIssuer.findUnique({ where: { id: issuer.id } })).toMatchObject({ sequenceNumber: 0 });
    expect(await db.payment.count({ where: { invoiceId: priority.id } })).toBe(0);
    expect(await db.invoice.findUnique({ where: { id: priority.id } })).toMatchObject({ status: "Draft", issuedAt: null, sentAt: null });

    await recordContractAdvance(request.id, { receivedOn: "2026-12-15", amount: 500, reference: request.reference, evidence: approved }, actor);
    expect(await pendingAdvanceReceipts(db)).toEqual(expect.arrayContaining([expect.objectContaining({ amount: 500, invoice: { currency: "EUR", client: { companyName: client.companyName } } })]));
    await InvoiceService.updateDraft(priority.id, { serviceApprovalEvidence: approved });
    const advance = await InvoiceIssuanceService.issue(priority.id);
    expect(advance).toMatchObject({ billingMode: "AdvancePayment", status: "Paid", total: 500, sentAt: null });
    expect(await db.payment.count({ where: { invoiceId: priority.id } })).toBe(1);
    expect(await InvoiceIssuanceService.issue(priority.id)).toMatchObject({ invoiceNumber: advance.invoiceNumber });
    expect(await pendingAdvanceReceipts(db)).not.toEqual(expect.arrayContaining([expect.objectContaining({ invoice: { currency: "EUR", client: { companyName: client.companyName } } })]));
    vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
    const final = await InvoiceService.createInvoice(InvoiceSchema.parse({
      clientId: client.id, contractId: contract.id, issueDate: "2026-12-31", billingMode: "Completed", installmentSlot: 2,
      billingPeriodStart: "2026-12-01", billingPeriodEnd: "2026-12-31", serviceApprovalEvidence: approved,
      items: [{ description: "Final balance after advance", unitPrice: 500, quantity: 1, billingCategory: "Installment" }],
    }));
    await InvoiceService.updateDraft(final.id, { advanceInvoiceId: advance.id });
    expect(await InvoiceIssuanceService.issue(final.id)).toMatchObject({ total: 0, subtotal: 0, taxAmount: 0 });
    expect(await getInstallmentPlan(contract.id, "2026-12-15")).toMatchObject({ installmentInvoiced: 1000, supplementaryInvoiced: 100, remaining: 0 });
    expect(await db.payment.count({ where: { invoice: { contractId: contract.id } } })).toBe(1);
  });
});
