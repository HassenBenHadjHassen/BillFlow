import { expect, it } from "vitest";
import db from "@/lib/db";
import { validSiret } from "@/lib/invoice-compliance";
import { readFullInvoicePdf } from "@/lib/mcp/document-text";
import { ContractService } from "@/services/contract.service";
import { InvoiceService } from "@/services/invoice.service";
import { applyIssuerMigration, previewIssuerMigration } from "@/services/issuer-configuration.service";
import { StorageService } from "@/services/storage.service";
import { InvoiceSchema } from "@/schemas";

it("imports verified legacy settings once and regenerates an existing draft with reviewed billing terms", async () => {
  const siren = "245914783";
  const siret = Array.from({ length: 10 }, (_, digit) => `${siren}0001${digit}`).find(validSiret)!;
  const identity = { companyName: "Example French studio", siret, country: "France",
    address: "1 rue du test", city: "Paris", postalCode: "75001" };
  const legacy = await db.companySettings.create({ data: { ...identity, email: "verified@example.invalid",
    phone: "+ +33 6 40 00 00 00", bankName: "Test bank", iban: "FR0012345678900012345678901", bic: "TESTFRPP" } });
  const wrongLegacy = await db.companySettings.create({ data: { ...identity, id: 2, companyName: "Example Trinibuy LTD", iban: "GB99TEST1234" } });
  const wrongIssuer = await db.invoiceIssuer.create({ data: { companyName: "Example LTD", legalName: "Example LTD", legalForm: "LTD",
    country: "United Kingdom", iban: "GB99TEST9876", sequencePrefix: "UK-TEST" } });
  const client = await db.client.create({ data: { companyName: "Example verified client", email: "client@example.invalid",
    country: "France", address: "2 rue du test", city: "Paris", postalCode: "75002", siret: "89407334500023", vatNumber: "FR06894073345",
    phone: "+ +33 6 15 56 15 21" } });
  const contract = await db.contract.create({ data: { clientId: client.id, contractNumber: "CTR-LEGACY-FIXTURE", title: "Support",
    amount: 500, startDate: new Date("2026-12-01"), paymentTerms: 7 } });
  const cancelled = await db.invoice.create({ data: { clientId: client.id, contractId: contract.id, invoiceNumber: "F-LEGACY-TEST",
    issueDate: new Date("2026-12-15"), dueDate: new Date("2026-12-22"), total: 500, status: "Cancelled" } });
  const input = InvoiceSchema.parse({ clientId: client.id, contractId: contract.id, issueDate: "2026-12-15",
    billingPeriodStart: "2026-12-01", billingPeriodEnd: "2026-12-31", invoiceNumber: "F-LEGACY-TEST-2",
    items: [{ description: "Solde des prestations de conseil informatique", quantity: 1, unitPrice: 500 }] });
  const draft = await InvoiceService.createInvoice(input);
  expect(draft).toMatchObject({ issuerId: null, dueDate: new Date("2026-12-22"), total: 500 });
  expect((await InvoiceService.draftFindings(draft.id)).map(({ code }) => code)).toEqual(expect.arrayContaining([
    "issuer_unknown", "contract_issuer_unknown", "client_type", "purchase_order_applicability",
  ]));

  const settings = { legacySettingsId: legacy.id,
    issuer: { ...identity, legalName: "Example French studio", legalForm: "EI", siren, sequencePrefix: "FR-TEST",
      businessSize: "Micro", defaultVatTreatment: "Franchise", defaultCurrency: "EUR", earlyDiscount: "néant" },
    client: { id: client.id, siren: "894073345" }, normalizeClients: false };
  const conflict = await previewIssuerMigration({ ...settings, legacySettingsId: wrongLegacy.id });
  expect(conflict.blockers.join(" ")).toContain("could not be tied");
  const preview = await previewIssuerMigration(settings);
  expect(preview).toMatchObject({ blockers: [], existingIssuerId: null, details: { ibanEnding: "8901", emailAvailable: true } });
  expect(JSON.stringify(preview)).not.toContain(legacy.iban!);
  expect(await db.client.findUniqueOrThrow({ where: { id: client.id } })).toEqual(client);
  expect(await db.invoiceIssuer.findUnique({ where: { siren } })).toBeNull();
  await expect(applyIssuerMigration(settings, preview.fingerprint, false)).rejects.toThrow("Confirm the backup");
  await expect(applyIssuerMigration(settings, "outdated", true)).rejects.toThrow("changed after preview");
  const { issuerId, updatedClients } = await applyIssuerMigration(settings, preview.fingerprint, true);
  expect(updatedClients).toBe(1);
  const issuer = await db.invoiceIssuer.findUniqueOrThrow({ where: { id: issuerId } });
  expect(issuer).toMatchObject({ siren, siret, iban: legacy.iban, phone: "+33 6 40 00 00 00", cutoverApprovedAt: null });
  expect(await db.invoiceIssuer.findUniqueOrThrow({ where: { id: wrongIssuer.id } })).toEqual(wrongIssuer);
  expect(await db.client.findUniqueOrThrow({ where: { id: client.id } })).toMatchObject({ customerType: "Business", siren: "894073345",
    phone: "+33 6 15 56 15 21", vatNumber: client.vatNumber, purchaseOrderRequired: null });
  const repeat = await previewIssuerMigration(settings);
  expect(await applyIssuerMigration(settings, repeat.fingerprint, true)).toEqual({ issuerId, updatedClients: 0 });
  expect(await db.invoiceIssuer.findUniqueOrThrow({ where: { id: issuerId } })).toEqual(issuer);

  await expect(ContractService.updateContract(contract.id, { issuerId })).rejects.toThrow("reviewed agreement");
  const approval = { reviewerId: "fixture-owner", confirmed: true, evidence: "Signed agreement and verified issuer addendum on file." };
  expect(await ContractService.updateContract(contract.id, { issuerId }, approval)).toMatchObject({ latePenaltyBasis: "RequiresReview" });
  expect((await InvoiceService.draftFindings(draft.id)).map(({ code }) => code)).toContain("contract_penalty_review");
  await ContractService.updateContract(contract.id, { issuerId, latePenaltyBasis: "LegalInterest", paymentMethod: "DirectDebit" }, approval);
  const findings = await InvoiceService.draftFindings(draft.id);
  expect(findings.map(({ code }) => code)).toEqual(expect.arrayContaining(["purchase_order_applicability", "penalty_conflict"]));
  expect(findings.map(({ code }) => code)).not.toContain("issuer_unknown");
  await db.client.update({ where: { id: client.id }, data: { purchaseOrderRequired: true } });
  expect((await InvoiceService.draftFindings(draft.id)).map(({ code }) => code)).toContain("purchase_order");
  await ContractService.updateContract(contract.id, { purchaseOrderRequired: false });
  expect((await InvoiceService.draftFindings(draft.id)).map(({ code }) => code)).not.toContain("purchase_order");
  const updated = await InvoiceService.updateDraft(draft.id, { purchaseOrderRequired: true, purchaseOrder: "PO-FIXTURE" });
  expect(updated).toMatchObject({ id: draft.id, issuerId, invoiceNumber: draft.invoiceNumber, draftReference: draft.invoiceNumber,
    total: 500, taxAmount: 0, vatTreatment: "Franchise", currency: "EUR", status: "Draft", issuedAt: null, sequenceNumber: null });

  async function pdfText(fileUrl: string) {
    const doc = await db.document.findFirstOrThrow({ where: { invoiceId: draft.id, fileUrl } });
    const { text } = await readFullInvoicePdf(await StorageService.getFileBuffer(doc.storagePath));
    return text;
  }
  const disputed = await pdfText(updated.pdfUrl!);
  expect(disputed).toContain("Indemnité forfaitaire");
  expect(disputed).not.toContain("Pénalités de retard");
  await ContractService.updateContract(contract.id, { latePenaltyBasis: "StatutoryDefault" }, approval);
  const finished = await pdfText((await InvoiceService.regeneratePdf(draft.id))!);
  for (const text of ["Example French studio EI", siren, siret, legacy.iban, legacy.bic, "verified@example.invalid",
    "Example verified client", "89407334500023", "+33 6 15 56 15 21", "PO-FIXTURE", "Prélèvement", "Escompte", "12,40", "40 €", "CIBS", "BROUILLON"]) {
    expect(finished).toContain(text);
  }
  expect(finished).not.toContain("Émetteur à confirmer");
  expect(await db.invoice.findUniqueOrThrow({ where: { id: cancelled.id } })).toEqual(cancelled);
  expect(await db.invoice.count({ where: { clientId: client.id } })).toBe(2);
  expect(await db.payment.count({ where: { invoice: { clientId: client.id } } })).toBe(0);
  await expect(InvoiceService.createInvoice({ ...input, issuerId: wrongIssuer.id })).rejects.toThrow("issuer named on this contract");
  const inherited = await InvoiceService.createInvoice({ ...input, contractId: null, invoiceNumber: "F-DEFAULT-FIXTURE" });
  expect(inherited).toMatchObject({ issuerId, vatTreatment: "Franchise", currency: "EUR" });
});
