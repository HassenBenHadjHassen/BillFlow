import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { bulkDeleteInvoicesAction, previewBulkInvoiceDeletionAction, setInvoiceTrashAction } from "@/actions/invoice.actions";
import { editInvoiceDraftAction } from "@/actions/invoice-compliance.actions";
import db from "@/lib/db";
import { InvoiceService } from "@/services/invoice.service";
import { PaymentService } from "@/services/payment.service";
import { StorageService } from "@/services/storage.service";

vi.mock("@/lib/auth", () => ({ requireAuth: async () => ({ id: "trash-test-owner" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

it("reuses a cancelled provisional reference, preserves its PDF, and restores a renamed draft", async () => {
  const client = await db.client.create({ data: { companyName: "Draft reference fixture", email: "ref@example.invalid" } });
  const data = { clientId: client.id, issueDate: "2026-12-15", items: [{ description: "Consulting", quantity: 1, unitPrice: 500 }] };
  const previous = await InvoiceService.createInvoice({ ...data, invoiceNumber: "F20261215-ALIZEE" });
  await db.invoice.update({ where: { id: previous.id }, data: { status: "Cancelled", isArchived: true } });
  const previousRow = await db.invoice.findUniqueOrThrow({ where: { id: previous.id } });
  const oldPdf = await db.document.findFirstOrThrow({ where: { invoiceId: previous.id, isArchived: false } });
  const oldBytes = await StorageService.getFileBuffer(oldPdf.storagePath);
  const target = await InvoiceService.createInvoice({ ...data, invoiceNumber: "F20261215-ALIZEE-3" });

  expect(await editInvoiceDraftAction(target.id, { invoiceNumber: previous.invoiceNumber })).toMatchObject({ success: true });
  expect(await db.invoice.findUnique({ where: { id: previous.id } })).toEqual(previousRow);
  expect(await StorageService.getFileBuffer(oldPdf.storagePath)).toEqual(oldBytes);
  expect(await db.configurationAudit.count({ where: { operation: "rename_invoice_draft", entityId: target.id } })).toBe(1);
  await expect(InvoiceService.createInvoice({ ...data, invoiceNumber: previous.invoiceNumber })).rejects.toThrow("active draft");

  expect(await setInvoiceTrashAction(target.id, true)).toEqual({ success: true });
  const replacement = await InvoiceService.createInvoice({ ...data, invoiceNumber: previous.invoiceNumber });
  expect(await setInvoiceTrashAction(target.id, false)).toMatchObject({ success: false, error: expect.stringContaining("active draft") });
  expect(await setInvoiceTrashAction(target.id, false, undefined, "RESTORED-DECEMBER")).toEqual({ success: true });
  expect(await db.invoice.findUnique({ where: { id: target.id } })).toMatchObject({ invoiceNumber: "RESTORED-DECEMBER", isArchived: false });
  expect(await db.invoice.findUnique({ where: { id: replacement.id } })).toMatchObject({ invoiceNumber: previous.invoiceNumber });
});

it("changes the old unique index without rewriting historical rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE "Invoice" ("id" TEXT PRIMARY KEY, "invoiceNumber" TEXT NOT NULL, "draftReference" TEXT, "source" TEXT, "status" TEXT,
        "isArchived" INTEGER, "issuedAt" TEXT, "sequenceNumber" INTEGER, "sentAt" TEXT, "legalSnapshot" TEXT, "pdfSha256" TEXT, "paymentDate" TEXT);
      CREATE UNIQUE INDEX "Invoice_invoiceNumber_key" ON "Invoice" ("invoiceNumber");
      INSERT INTO "Invoice" ("id", "invoiceNumber", "draftReference", "source", "status", "isArchived", "sequenceNumber") VALUES
        ('old-draft', 'DRAFT-1', 'DRAFT-1', 'Generated', 'Cancelled', 1, NULL),
        ('history', 'LEGAL-1', 'OLD-1', 'Generated', 'Cancelled', 1, 1),
        ('legacy', 'LEGACY-1', NULL, NULL, 'Cancelled', 1, NULL);
    `);
    const before = db.prepare('SELECT * FROM "Invoice" ORDER BY "id"').all();
    const migration = readFileSync(new URL("../prisma/invoice-reference-lifecycle-upgrade.sql", import.meta.url), "utf8");
    db.exec(migration);
    db.exec(migration);
    expect(db.prepare('SELECT * FROM "Invoice" ORDER BY "id"').all()).toEqual(before);
    const create = db.prepare(`INSERT INTO "Invoice" ("id", "invoiceNumber", "draftReference", "source", "status", "isArchived")
      VALUES (?, ?, ?, 'Generated', 'Draft', 0)`);
    expect(create.run("active", "DRAFT-1", "DRAFT-1").changes).toBe(1);
    for (const number of ["DRAFT-1", "LEGAL-1", "LEGACY-1"]) expect(() => create.run(number, number, number)).toThrow(/unique/i);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally { db.close(); }
});

it("moves drafts and cancelled invoices to Trash and restores their records and PDFs", async () => {
  const client = await db.client.create({ data: { companyName: "Trash test client", email: "trash@example.invalid" } });
  const draft = await InvoiceService.createInvoice({
    clientId: client.id, issueDate: "2026-12-15", items: [{ description: "Consulting", quantity: 1, unitPrice: 250 }],
  });
  const draftDocument = await db.document.findFirstOrThrow({ where: { invoiceId: draft.id } });
  const draftPdf = await StorageService.getFileBuffer(draftDocument.storagePath);
  const cancelled = await db.invoice.create({ data: {
    clientId: client.id, status: "Cancelled", invoiceNumber: "ORIGINAL-000015", sequenceNumber: 15,
    issuedAt: new Date("2026-12-15"), issueDate: new Date("2026-12-15"), dueDate: new Date("2026-12-30"),
    total: 250, pdfUrl: "/original-000015.pdf", legalSnapshot: JSON.stringify({ original: true }),
    payments: { create: { amount: 100, reference: "Payment history fixture" } },
    documents: { create: { name: "Original invoice", type: "Invoice", fileUrl: "/original-000015.pdf",
      storagePath: "original-000015.pdf", fileSize: 1, mimeType: "application/pdf" } },
  }, include: { payments: true, documents: true } });
  const issued = await db.invoice.create({ data: {
    clientId: client.id, status: "Issued", invoiceNumber: "ORIGINAL-000016", issuedAt: new Date("2026-12-15"),
    issueDate: new Date("2026-12-15"), dueDate: new Date("2026-12-30"), total: 400,
  } });

  expect(await setInvoiceTrashAction(issued.id, true)).toMatchObject({ success: false });
  expect(await setInvoiceTrashAction(draft.id, true)).toEqual({ success: true });
  expect(await setInvoiceTrashAction(cancelled.id, true)).toEqual({ success: true });
  expect(await setInvoiceTrashAction(cancelled.id, true)).toEqual({ success: true });
  expect((await InvoiceService.getInvoices({ clientId: client.id })).map(({ id }) => id)).toEqual([issued.id]);
  expect((await InvoiceService.getInvoices({ clientId: client.id, archivedOnly: true })).map(({ id }) => id).sort()).toEqual([draft.id, cancelled.id].sort());
  expect(await StorageService.getFileBuffer(draftDocument.storagePath)).toEqual(draftPdf);
  expect(await db.invoice.findUnique({ where: { id: cancelled.id }, include: { payments: true, documents: true } })).toMatchObject({
    isArchived: true, status: "Cancelled", invoiceNumber: cancelled.invoiceNumber, sequenceNumber: 15, issuedAt: cancelled.issuedAt,
    legalSnapshot: cancelled.legalSnapshot, pdfUrl: cancelled.pdfUrl, payments: cancelled.payments, documents: cancelled.documents,
  });
  await expect(PaymentService.deletePayment(cancelled.payments[0].id)).rejects.toThrow("Restore the invoice");

  expect(await setInvoiceTrashAction(cancelled.id, false)).toEqual({ success: true });
  expect(await setInvoiceTrashAction(draft.id, false)).toEqual({ success: true });
  expect(await InvoiceService.getInvoices({ clientId: client.id, archivedOnly: true })).toEqual([]);
  expect((await InvoiceService.getInvoices()).find(({ id }) => id === cancelled.id)?.computedStatus).toBe("Cancelled");
  expect((await db.configurationAudit.findMany({ where: { entityId: cancelled.id }, select: { operation: true } }))
    .map(({ operation }) => operation).sort()).toEqual(["move_invoice_to_trash", "restore_invoice"]);
});

it("previews dashboard bulk deletion by status before moving only approved invoices", async () => {
  const client = await db.client.create({ data: { companyName: "Bulk trash client", email: "bulk-trash@example.invalid" } });
  const seed = (status: string) => db.invoice.create({ data: { clientId: client.id, status, invoiceNumber: `BULK-${status}`,
    issueDate: new Date("2026-12-15"), dueDate: new Date("2026-12-30"), total: 250,
    issuedAt: status === "Draft" ? null : new Date("2026-12-15") } });
  const draft = await seed("Draft");
  const cancelled = await seed("Cancelled");
  const paid = await seed("Paid");
  const preview = await previewBulkInvoiceDeletionAction(["Draft", "Cancelled"]);
  expect(preview).toMatchObject({ success: true });
  if (!preview.success) throw new Error(preview.error);
  expect(preview.invoices.map(({ id }) => id)).toEqual(expect.arrayContaining([draft.id, cancelled.id]));
  expect(preview.invoices.map(({ id }) => id)).not.toContain(paid.id);
  expect(await bulkDeleteInvoicesAction(["Draft", "Cancelled"], preview.previewToken, false, false)).toMatchObject({ success: false });
  expect(await bulkDeleteInvoicesAction(["Cancelled"], preview.previewToken, false, true)).toMatchObject({ success: false });
  expect(await bulkDeleteInvoicesAction(["Draft", "Cancelled"], preview.previewToken, false, true)).toMatchObject({ success: true });
  expect(await db.invoice.count({ where: { id: { in: [draft.id, cancelled.id] }, isArchived: true } })).toBe(2);
  expect(await db.invoice.findUnique({ where: { id: paid.id } })).toMatchObject({ status: "Paid", isArchived: false });
});
