import db from "@/lib/db";
import { auditInvoiceRecords } from "./invoice-audit.service";

export async function auditInvoiceVault() {
  const [invoices, documents, issuers] = await db.$transaction([
    db.invoice.findMany({ include: { client: true, issuer: true, contract: true, items: true }, orderBy: [{ issueDate: "desc" }, { id: "asc" }] }),
    db.document.findMany({ where: { type: "Invoice", mimeType: "application/pdf" } }),
    db.invoiceIssuer.findMany(),
  ]);
  return auditInvoiceRecords(invoices, documents, issuers);
}
