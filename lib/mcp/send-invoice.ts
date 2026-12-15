import db from "@/lib/db";
import { MAX_FILE_SIZE, StorageService } from "@/services/storage.service";
import { getInvoiceMailer } from "@/services/invoice-mail.service";
import { invoiceMessage } from "@/services/invoice-notification.service";
import { createHash } from "node:crypto";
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
    const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { client: true } });
    if (!invoice || invoice.isArchived || ["Draft", "Cancelled", "Superseded"].includes(invoice.status) || invoice.client.isArchived ||
        !invoice.issuedAt || !invoice.legalSnapshot || !invoice.pdfSha256 || !invoice.pdfUrl) {
      throw new BillFlowActionError("Choose an issued invoice with its verified original PDF. Issue the draft in BillFlow first.");
    }
    const snapshot = JSON.parse(invoice.legalSnapshot) as { pdf: { client: { email?: string }; company: { legalName: string } } };
    if (snapshot.pdf.client.email?.trim().toLowerCase() !== recipient) {
      throw new BillFlowActionError("The confirmed recipient must match the billing email recorded at issuance.");
    }
    const attachment = await tx.document.findFirst({ where: { invoiceId, fileUrl: invoice.pdfUrl, type: "Invoice", isArchived: false } });
    if (!attachment || attachment.fileSize > MAX_FILE_SIZE || attachment.mimeType !== "application/pdf") {
      throw new BillFlowActionError("The original invoice PDF is unavailable.");
    }
    const pdf = await StorageService.getFileBuffer(attachment.storagePath).catch(() => {
      throw new BillFlowActionError("The original PDF is missing from storage.");
    });
    if (pdf.byteLength > MAX_FILE_SIZE || createHash("sha256").update(pdf).digest("hex") !== invoice.pdfSha256) {
      throw new BillFlowActionError("The stored file differs from the original invoice PDF.");
    }
    const senderName = snapshot.pdf.company.legalName;
    const message = await invoiceMessage({ ...invoice, senderName }, "invoice", tx);
    return { invoice, pdf, senderName, message };
  }, { timeout: 15_000 }).catch(async (error: unknown) => {
    const saved = await db.mcpOperation.findUnique({ where: { id } });
    if (saved) return { delivery: operationResult<Delivery>(saved, hash) };
    throw error;
  });
  if ("delivery" in details) return details.delivery;

  const { invoice, pdf, senderName, message } = details;
  try {
    await mail({ number: invoice.invoiceNumber, recipient, senderName, ...message, pdf, messageKey: id.split(":")[1] });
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
      const sentAt = new Date();
      await tx.invoice.updateMany({ where: { id: invoiceId, status: "Issued", isArchived: false }, data: { status: "Sent" } });
      await tx.invoice.update({ where: { id: invoiceId }, data: { sentAt } });
      const latest = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { status: true } });
      const delivery = { invoiceId, invoiceNumber: invoice.invoiceNumber, recipient, sentAt: new Date().toISOString(), status: latest.status };
      await tx.mcpOperation.update({ where: { id }, data: { result: JSON.stringify(delivery) } });
      return delivery;
    });
  } catch {
    throw new BillFlowActionError("The mail server accepted the invoice, but BillFlow could not save the send record. Check the delivery before retrying.");
  }
}
