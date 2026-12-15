import { afterEach, expect, it, vi } from "vitest";
import { createInvoiceAction, updateInvoiceStatusAction } from "@/actions/invoice.actions";
import { editInvoiceDraftAction } from "@/actions/invoice-compliance.actions";
import db from "@/lib/db";
import { effectiveBilling } from "@/lib/billing-preferences";
import { InvoiceService } from "@/services/invoice.service";

vi.mock("@/lib/auth", () => ({ requireAuth: async () => ({ id: "fixture-owner" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
afterEach(() => vi.useRealTimers());

it("resolves invoices, contract, client, issuer and global preferences in order", () => {
  const application = { defaultPaymentTerms: 30, defaultCurrency: "EUR", billingPreferences: { pdfTheme: "Blue" } };
  const issuer = { defaultCurrency: "GBP", billingPreferences: { paymentTerms: 10, pdfTheme: "Green" } };
  const client = { purchaseOrderRequired: true, billingPreferences: { currency: "USD", paymentTerms: 8 } };
  const contract = { currency: "CHF", paymentTerms: 5, purchaseOrderRequired: true, purchaseOrder: "PO-123" };
  expect(effectiveBilling({ application, issuer, client, contract, invoice: { currency: "CAD", purchaseOrderRequired: false } }))
    .toMatchObject({ currency: { value: "CAD", source: "invoice" }, paymentTerms: { value: 5, source: "contract" },
      purchaseOrder: { value: "PO-123", source: "contract" }, purchaseOrderRequired: { value: true, source: "contract" },
      pdfTheme: { value: "Green", source: "issuer" } });
  expect(effectiveBilling({ application, issuer, client }).paymentTerms).toEqual({ value: 8, source: "client" });
  expect(effectiveBilling({ application, issuer }).paymentTerms).toEqual({ value: 10, source: "issuer" });
  expect(effectiveBilling({ application }).paymentTerms).toEqual({ value: 30, source: "application" });
});

it("saves, reviews and issues an ordinary dashboard invoice without a contract or inferred completion date", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  const issuer = await db.invoiceIssuer.create({ data: {
    legalName: "Camille Martin", companyName: "Studio Example", legalForm: "EI", country: "France", businessSize: "Micro",
    address: "1 rue du test", city: "Paris", postalCode: "75001", siret: "73282932000074", siren: "732829320",
    defaultVatTreatment: "Franchise", defaultCurrency: "EUR", paymentMethod: "BankTransfer", earlyDiscount: "Néant",
    cutoverApprovedAt: new Date(), sequencePrefix: "UI-FIXTURE", billingPreferences: { operationType: "Services", paymentTerms: 12 },
  } });
  await db.companySettings.create({ data: { defaultIssuerId: issuer.id, billingPreferences: { notes: "Merci pour votre confiance." } } });
  const client = await db.client.create({ data: {
    companyName: "Client Example SAS", email: "billing@example.invalid", address: "2 rue du test", city: "Paris",
    postalCode: "75002", country: "France", purchaseOrderRequired: false, customerType: "Business",
  } });
  const input = { clientId: client.id, issueDate: "2026-12-15", items: [{ description: "Consulting", quantity: 1, unitPrice: 250 }] };
  const requestId = "9ac65a8a-dd75-40b3-a175-6868a4c73e6a";
  const created = await createInvoiceAction(input, requestId);
  expect(created.success).toBe(true);
  const id = created.invoice!.id;
  expect((await createInvoiceAction(input, requestId)).invoice?.id).toBe(id);
  const { findings, invoice } = await InvoiceService.previewDraft(id);
  expect(invoice).toMatchObject({ dueDate: new Date("2026-12-27"), issuerId: issuer.id, contractId: null, operationType: "Services",
    serviceDate: null, total: 250, notes: "Merci pour votre confiance.", status: "Draft" });
  expect(findings.map(({ code }) => code)).toEqual(["service_date"]);
  expect((await updateInvoiceStatusAction(id, "Issued")).success).toBe(false);
  expect((await updateInvoiceStatusAction(id, "Issued", true)).success).toBe(false);
  expect(await db.invoiceIssuer.findUnique({ where: { id: issuer.id }, select: { sequenceNumber: true } })).toEqual({ sequenceNumber: 0 });
  expect((await editInvoiceDraftAction(id, { serviceDate: "2026-12-14" })).success).toBe(true);
  expect((await updateInvoiceStatusAction(id, "Issued", true)).invoice).toMatchObject({
    invoiceNumber: "UI-FIXTURE-000001", status: "Issued", total: 250,
  });
  expect(await db.payment.count({ where: { invoiceId: id } })).toBe(0);
});
