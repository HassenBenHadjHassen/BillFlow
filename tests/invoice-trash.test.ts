import { expect, it, vi } from "vitest";
import { bulkDeleteInvoicesAction, previewBulkInvoiceDeletionAction, setInvoiceTrashAction } from "@/actions/invoice.actions";
import db from "@/lib/db";
import { InvoiceService } from "@/services/invoice.service";
import { PaymentService } from "@/services/payment.service";
import { StorageService } from "@/services/storage.service";

vi.mock("@/lib/auth", () => ({ requireAuth: async () => ({ id: "trash-test-owner" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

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
  expect((await InvoiceService.getInvoices()).map(({ id }) => id)).toEqual([issued.id]);
  expect((await InvoiceService.getInvoices({ archivedOnly: true })).map(({ id }) => id).sort()).toEqual([draft.id, cancelled.id].sort());
  expect(await StorageService.getFileBuffer(draftDocument.storagePath)).toEqual(draftPdf);
  expect(await db.invoice.findUnique({ where: { id: cancelled.id }, include: { payments: true, documents: true } })).toMatchObject({
    isArchived: true, status: "Cancelled", invoiceNumber: cancelled.invoiceNumber, sequenceNumber: 15, issuedAt: cancelled.issuedAt,
    legalSnapshot: cancelled.legalSnapshot, pdfUrl: cancelled.pdfUrl, payments: cancelled.payments, documents: cancelled.documents,
  });
  await expect(PaymentService.deletePayment(cancelled.payments[0].id)).rejects.toThrow("Restore the invoice");

  expect(await setInvoiceTrashAction(cancelled.id, false)).toEqual({ success: true });
  expect(await setInvoiceTrashAction(draft.id, false)).toEqual({ success: true });
  expect(await InvoiceService.getInvoices({ archivedOnly: true })).toEqual([]);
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
