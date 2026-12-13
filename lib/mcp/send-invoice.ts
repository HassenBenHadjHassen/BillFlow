import db from "@/lib/db";
import { MAX_FILE_SIZE, StorageService } from "@/services/storage.service";
import { getInvoiceMailer } from "@/services/invoice-mail.service";
import { PdfService } from "@/services/pdf.service";
import { BillFlowActionError, operationId, operationResult, requestHash } from "./mutations";

type Delivery = { invoiceId: string; invoiceNumber: string; recipient: string; sentAt: string; status: string };

export async function sendInvoice(invoiceId: string, recipientEmail: string) {
  if (invoiceId.startsWith("invoice:")) invoiceId = invoiceId.slice("invoice:".length);
  const id = operationId("send_invoice", invoiceId);
  const recipient = recipientEmail.trim().toLowerCase();
  const hash = requestHash(recipient);
  const previous = await db.mcpOperation.findUnique({ where: { id } });
  if (previous) return operationResult<Delivery>(previous, hash);

  const mail = getInvoiceMailer();
  if (!mail) throw new BillFlowActionError("Invoice email is unavailable until SMTP is configured in BillFlow.");

  const details = await db.$transaction(async (tx) => {
    await tx.mcpOperation.create({ data: { id, requestHash: hash } });
    const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: {
      client: true, contract: true, items: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] },
    } });
    if (!invoice || invoice.isArchived || invoice.status === "Cancelled" || invoice.client.isArchived) {
      throw new BillFlowActionError("Choose an active invoice for an active client.");
    }
    if (invoice.client.email.trim().toLowerCase() !== recipient) {
      throw new BillFlowActionError("The confirmed recipient must match the email on the invoice’s client record.");
    }
    const company = await tx.companySettings.findFirst() || { companyName: "My Business" };
    let pdf: Uint8Array;
    if (invoice.pdfUrl) {
      const attachment = await tx.document.findFirst({ where: { invoiceId, fileUrl: invoice.pdfUrl, type: "Invoice", isArchived: false } });
      if (!attachment || attachment.fileSize > MAX_FILE_SIZE || attachment.mimeType !== "application/pdf") {
        throw new BillFlowActionError("The invoice’s PDF is unavailable. Attach or regenerate the PDF in BillFlow first.");
      }
      pdf = await StorageService.getFileBuffer(attachment.storagePath).catch(() => {
        throw new BillFlowActionError("The invoice’s PDF is missing from storage. Restore it in BillFlow first.");
      });
      if (pdf.byteLength > MAX_FILE_SIZE) throw new BillFlowActionError("The invoice PDF exceeds BillFlow’s attachment limit.");
      StorageService.verifyMagicBytes(Buffer.from(pdf), ".pdf");
    } else {
      if (!invoice.items.length) throw new BillFlowActionError("Attach the original invoice PDF in BillFlow before emailing this imported invoice.");
      pdf = await PdfService.generateInvoicePdf({ invoice, client: invoice.client, contract: invoice.contract, items: invoice.items, company });
    }
    return { invoice, pdf, senderName: company.companyName };
  }, { timeout: 15_000 }).catch(async (error: unknown) => {
    const saved = await db.mcpOperation.findUnique({ where: { id } });
    if (saved) return { delivery: operationResult<Delivery>(saved, hash) };
    throw error;
  });
  if ("delivery" in details) return details.delivery;

  const { invoice, pdf, senderName } = details;
  try {
    await mail({ number: invoice.invoiceNumber, recipient, senderName, total: invoice.total,
      currency: invoice.currency, pdf, messageKey: id.split(":")[1] });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "EAUTH" || code === "EENVELOPE") {
      await db.mcpOperation.delete({ where: { id } });
      throw new BillFlowActionError("The mail server rejected authentication or the recipient. Check SMTP settings before retrying.");
    }
    throw new BillFlowActionError("The mail server did not confirm delivery. Check the SMTP logs for this invoice before attempting to send it again.");
  }

  try {
    return await db.$transaction(async (tx) => {
      await tx.invoice.updateMany({ where: { id: invoiceId, status: "Draft", isArchived: false }, data: { status: "Sent" } });
      const latest = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { status: true } });
      const delivery = { invoiceId, invoiceNumber: invoice.invoiceNumber, recipient, sentAt: new Date().toISOString(), status: latest.status };
      await tx.mcpOperation.update({ where: { id }, data: { result: JSON.stringify(delivery) } });
      return delivery;
    });
  } catch {
    throw new BillFlowActionError("The mail server accepted the invoice, but BillFlow could not save the send record. Check the delivery before retrying.");
  }
}
