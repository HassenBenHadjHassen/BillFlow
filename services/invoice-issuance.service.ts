import { InvoiceComplianceError, frenchDate } from "@/lib/invoice-compliance";
import { invoiceInclude, invoiceTransaction, isDraft, persistInvoicePdf, prepareInvoiceDocument, type InvoiceRecord, type InvoiceTransaction } from "./invoice-record";
import { requestReceipts } from "./payment-request.service";
import { reservedReferences } from "./invoice-reference";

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

  static async finalize(record: InvoiceRecord, context: InvoiceTransaction, correctionNotice?: string, now = new Date(), replacingId?: string) {
    const { tx } = context;
    const issueDate = frenchDate(now);
    const document = await prepareInvoiceDocument(tx, record, issueDate, replacingId);
    const blockers = document.findings.filter(({ severity }) => severity !== "Warning");
    const issuerId = document.issuerId;
    if (blockers.length || !issuerId) throw new InvoiceComplianceError(blockers);
    const day = new Date(issueDate);
    const updated = await tx.invoiceIssuer.updateMany({
      where: { id: issuerId, cutoverApprovedAt: { not: null }, OR: [{ lastIssueDate: null }, { lastIssueDate: { lte: day } }] },
      data: { sequenceNumber: { increment: 1 }, lastIssueDate: day },
    });
    if (!updated.count) throw new Error("The issue date precedes the last invoice in this issuer's sequence.");
    const { sequenceNumber, sequencePrefix } = await tx.invoiceIssuer.findUniqueOrThrow({ where: { id: issuerId } });
    const invoiceNumber = `${sequencePrefix}-${String(sequenceNumber).padStart(6, "0")}`;
    if ((await reservedReferences(tx, invoiceNumber, { excludeId: record.id })).length) {
      throw new Error("The next legal invoice number already exists. Review the numbering cutover.");
    }
    const data = document.data;
    data.invoice = { ...data.invoice, invoiceNumber, issueDate: day, status: "Issued", showUnitPrice: true };
    if (data.legal) data.legal.correctionNotice = correctionNotice;
    const pdf = await persistInvoicePdf(record, data, context);
    const request = record.billingMode === "AdvancePayment" ? await tx.contractPaymentRequest.findFirstOrThrow({
      where: { invoiceId: record.id, status: "Paid" }, include: { receipts: requestReceipts },
    }) : null;
    if (request) {
      await tx.payment.createMany({ data: request.receipts.map((receipt) => ({
        invoiceId: record.id, paymentDate: receipt.receivedOn, reference: receipt.reference,
        amount: receipt.amount, paymentMethod: data.invoice.paymentMethod ?? "Other",
        notes: `Versement contractuel ${request.reference}`,
      })) });
    }
    return tx.invoice.update({
      where: { id: record.id },
      data: {
        status: request ? "Paid" : "Issued", paymentDate: request?.receipts.at(-1)?.receivedOn, issuedAt: now, issueDate: day, invoiceNumber, sequenceNumber, showUnitPrice: true,
        draftReference: record.draftReference ?? record.invoiceNumber,
        issuerId, vatTreatment: document.vatTreatment, operationType: data.invoice.operationType,
        pdfUrl: pdf.fileUrl, pdfSha256: pdf.sha256,
        legalSnapshot: JSON.stringify({
          version: 1, issuerId, vatTreatment: document.vatTreatment, clientType: document.clientType,
          payment: document.payment, pdf: data, pdfSha256: pdf.sha256,
          billing: { mode: record.billingMode, installmentSlot: record.installmentSlot, installmentTreatment: record.installmentTreatment,
            allocatesInstallment: record.installmentSlot !== null,
            installmentEvidence: record.installmentEvidence, serviceApprovalEvidence: record.serviceApprovalEvidence,
            contractTerms: record.installmentSlot ? record.contract?.recurringInvoiceTerms : undefined,
            items: record.items.map(({ billingCategory, performanceDate, approvalEvidence }) => ({ billingCategory, performanceDate, approvalEvidence })) },
        }),
      },
      include: invoiceInclude,
    });
  }
}
