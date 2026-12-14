import { InvoiceComplianceError, frenchDate, resolveVatTreatment } from "@/lib/invoice-compliance";
import { invoiceInclude, invoiceTransaction, isDraft, persistInvoicePdf, prepareInvoiceDocument, type InvoiceRecord, type InvoiceTransaction } from "./invoice-record";

export class InvoiceIssuanceService {
  static async issue(id: string, transaction?: InvoiceTransaction) {
    const issue = async (context: InvoiceTransaction) => {
      const invoice = await context.tx.invoice.findUniqueOrThrow({ where: { id }, include: invoiceInclude });
      if (invoice.issuedAt && invoice.legalSnapshot && invoice.pdfSha256 && !invoice.isArchived && invoice.kind === "Invoice") return invoice;
      if (!isDraft(invoice) || invoice.isArchived) throw new Error("Choose an active draft without recorded payments.");
      return this.finalize(invoice, context);
    };
    return transaction ? issue(transaction) : invoiceTransaction(issue);
  }

  static async finalize(record: InvoiceRecord, context: InvoiceTransaction, correctionNotice?: string, now = new Date()) {
    const { tx } = context;
    const issueDate = frenchDate(now);
    const proposed = {
      ...record,
      vatTreatment: resolveVatTreatment(record.vatTreatment, record.vatNotice),
      operationType: record.operationType ?? (record.contractId ? "Services" : null),
    };
    const document = await prepareInvoiceDocument(tx, proposed, issueDate);
    const blockers = document.findings.filter(({ severity }) => severity !== "Warning");
    if (blockers.length || !record.issuerId) throw new InvoiceComplianceError(blockers);
    const day = new Date(issueDate);
    const updated = await tx.invoiceIssuer.updateMany({
      where: { id: record.issuerId, cutoverApprovedAt: { not: null }, OR: [{ lastIssueDate: null }, { lastIssueDate: { lte: day } }] },
      data: { sequenceNumber: { increment: 1 }, lastIssueDate: day },
    });
    if (!updated.count) throw new Error("The issue date precedes the last invoice in this issuer's sequence.");
    const { sequenceNumber, sequencePrefix } = await tx.invoiceIssuer.findUniqueOrThrow({ where: { id: record.issuerId } });
    const invoiceNumber = `${sequencePrefix}-${String(sequenceNumber).padStart(6, "0")}`;
    if (await tx.invoice.findUnique({ where: { invoiceNumber } })) {
      throw new Error("The next legal invoice number already exists. Review the numbering cutover.");
    }
    const data = document.data;
    data.invoice = { ...data.invoice, invoiceNumber, issueDate: day, status: "Issued", showUnitPrice: true };
    if (data.legal) data.legal.correctionNotice = correctionNotice;
    const pdf = await persistInvoicePdf(record, data, context);
    return tx.invoice.update({
      where: { id: record.id },
      data: {
        status: "Issued", issuedAt: now, issueDate: day, invoiceNumber, sequenceNumber, showUnitPrice: true,
        draftReference: record.draftReference ?? record.invoiceNumber,
        vatTreatment: proposed.vatTreatment, operationType: proposed.operationType,
        pdfUrl: pdf.fileUrl, pdfSha256: pdf.sha256,
        legalSnapshot: JSON.stringify({
          version: 1, issuerId: record.issuerId, vatTreatment: proposed.vatTreatment, clientType: document.clientType,
          payment: document.payment, pdf: data, pdfSha256: pdf.sha256,
        }),
      },
      include: invoiceInclude,
    });
  }
}
