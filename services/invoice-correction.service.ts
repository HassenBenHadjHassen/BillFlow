import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import db from "@/lib/db";
import { calculateInvoicePaymentStatus, roundMoney } from "@/lib/financial";
import { dateKey, frenchDate, InvoiceComplianceError, resolveVatTreatment } from "@/lib/invoice-compliance";
import { billingAmounts } from "@/lib/contract-billing";
import { readFullInvoicePdf, readVaultFile } from "@/lib/mcp/document-text";
import { operationId } from "@/lib/mcp/mutations";
import { InvoiceIssuanceService } from "./invoice-issuance.service";
import { invoiceInclude, invoiceTransaction, isDraft, prepareInvoiceDocument, type InvoiceTransaction } from "./invoice-record";

type CorrectionInput = { originalId: string; draftId: string };

function taxBreakdown(items: { taxRate: number; total: number }[]) {
  const amounts = new Map<number, number>();
  for (const { taxRate, total } of items) amounts.set(taxRate, roundMoney((amounts.get(taxRate) ?? 0) + total));
  return JSON.stringify([...amounts].sort(([left], [right]) => left - right));
}

async function proposedCorrection(tx: Prisma.TransactionClient, { originalId, draftId }: CorrectionInput) {
  const [original, draft] = await Promise.all([
    tx.invoice.findUniqueOrThrow({ where: { id: originalId }, include: invoiceInclude }),
    tx.invoice.findUniqueOrThrow({ where: { id: draftId }, include: invoiceInclude }),
  ]);
  if (original.isArchived || ["Draft", "Cancelled", "Superseded"].includes(original.status) || original.kind === "CreditNote") {
    throw new Error("Choose an active issued invoice to correct.");
  }
  const pendingDelivery = await tx.mcpOperation.findUnique({ where: { id: operationId("send_invoice", original.id) } });
  if (pendingDelivery && !pendingDelivery.result) throw new Error("Resolve the original invoice's pending delivery before issuing a correction.");
  if (!isDraft(draft) || draft.isArchived || draft.kind !== "Invoice" || !draft.issuerId || draft.clientId !== original.clientId ||
      draft.contractId !== original.contractId || (original.issuerId && draft.issuerId !== original.issuerId)) {
    throw new Error("Choose an active correction draft with the same client, contract and legal issuer.");
  }
  if ([original, draft].some(({ billingMode, advanceInvoiceId }) => billingMode === "AdvancePayment" || advanceInvoiceId)) {
    throw new Error("Review the linked advance and final invoice together before correcting this reconciliation.");
  }
  if (original.installmentSlot !== draft.installmentSlot || original.installmentTreatment !== draft.installmentTreatment ||
      JSON.stringify(billingAmounts(original.items)) !== JSON.stringify(billingAmounts(draft.items)) && original.items.some(({ billingCategory }) => billingCategory) ||
      (original.installmentSlot != null && (dateKey(original.billingPeriodStart) !== dateKey(draft.billingPeriodStart) ||
        dateKey(original.billingPeriodEnd) !== dateKey(draft.billingPeriodEnd)))) {
    throw new Error("Choose a correction draft that preserves the contractual allocation and billing period.");
  }
  const originalPdf = original.pdfUrl && await tx.document.findFirst({
    where: { invoiceId: original.id, type: "Invoice", mimeType: "application/pdf", fileUrl: original.pdfUrl },
  });
  const bytes = originalPdf && await readVaultFile(originalPdf.storagePath).catch(() => null);
  if (!bytes) throw new Error("Establish the original PDF in the vault before approving a correction.");
  const originalHash = createHash("sha256").update(bytes).digest("hex");
  if (original.pdfSha256 && original.pdfSha256 !== originalHash) throw new Error("The original PDF differs from the issued copy.");
  if (original.contract?.issuerId && original.contract.issuerId !== draft.issuerId) {
    throw new Error("The original contract names a different legal issuer.");
  }
  if (!original.issuerId) {
    const extracted = await readFullInvoicePdf(bytes).catch(() => null);
    const normalize = (value: string) => value.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");
    const originalText = extracted?.text ?? "";
    const issuerBlock = originalText.match(/(?:[ée]metteur|seller|issued by)\s*[:\n]\s*([\s\S]*?)(?:client\s*\/|bill to|customer|factur[ée] [àa])/i)?.[1];
    const issuerText = normalize(issuerBlock ?? originalText);
    const otherIssuers = await tx.invoiceIssuer.findMany({ where: { id: { not: draft.issuerId } }, select: { legalName: true, siren: true, siret: true } });
    const otherMatch = issuerBlock && otherIssuers.some(({ legalName, siren, siret }) =>
      [legalName, siren, siret].some((value) => value && issuerText.includes(normalize(value))));
    const matchesIssuer = draft.issuer && [draft.issuer.siren, draft.issuer.siret, issuerBlock && draft.issuer.legalName]
      .some((value) => value && issuerText.includes(normalize(value)));
    if (otherMatch || (!matchesIssuer && original.contract?.issuerId !== draft.issuerId)) {
      throw new Error("Establish the original legal issuer from the original PDF or its verified contract before selecting this draft.");
    }
  }
  const currentVat = resolveVatTreatment(original.vatTreatment, original.vatNotice);
  const nextVat = resolveVatTreatment(draft.vatTreatment, draft.vatNotice);
  if (original.currency !== draft.currency || original.total !== draft.total || original.subtotal !== draft.subtotal ||
      original.taxAmount !== draft.taxAmount || (currentVat && currentVat !== nextVat) ||
      (original.items.length > 0 && taxBreakdown(original.items) !== taxBreakdown(draft.items))) {
    throw new Error("This workflow corrects legal information with the same currency, net amount, VAT and gross amount. Review financial changes with your accountant.");
  }
  const rootId = original.correctionRootId ?? original.id;
  const payments = await tx.payment.findMany({ where: { invoiceId: rootId }, orderBy: [{ paymentDate: "asc" }, { id: "asc" }] });
  const paid = roundMoney(payments.reduce((sum, payment) => sum + payment.amount, 0));
  if (paid > original.total || (["Paid", "PartiallyPaid"].includes(original.status) && !paid)) {
    throw new Error("Reconcile the original payment records before approving this correction.");
  }
  const proposed = { ...draft, operationType: draft.operationType ?? (draft.contractId ? "Services" : null) };
  const document = await prepareInvoiceDocument(tx, proposed, frenchDate(), original.id);
  // The reviewer checks the invoice itself, including legal entities whose details are absent from this database.
  const fingerprint = createHash("sha256").update(JSON.stringify({
    originalId, draftId, rootId, originalHash, invoiceDate: original.issueDate, originalNumber: original.invoiceNumber,
    proposed: document.data, terms: document.payment, vatTreatment: nextVat, draftRevision: draft.updatedAt,
    originalStatus: original.status, payments,
  })).digest("hex");
  return {
    original, draft: proposed, rootId, payments, paid, originalHash, fingerprint,
    review: {
      originalId, draftId, originalNumber: original.invoiceNumber, originalDate: dateKey(original.issueDate), originalPdf: original.pdfUrl,
      draftReference: draft.invoiceNumber, proposedIssueDate: dateKey(draft.issueDate), issuer: draft.issuer?.legalName,
      issuerId: draft.issuerId, issuerConfirmedByOriginal: original.issuerId === draft.issuerId,
      currency: original.currency, subtotal: original.subtotal, vat: original.taxAmount,
      total: original.total, paid, outstanding: roundMoney(original.total - paid), findings: document.findings,
      method: paid > 0 ? "CreditNoteAndReplacement" as const : "Replacement" as const,
      payments: payments.map(({ id, amount, paymentDate, reference }) => ({ id, amount, paymentDate, reference })),
    },
  };
}

export class InvoiceCorrectionService {
  static async preview(input: CorrectionInput) {
    return db.$transaction(async (tx) => {
      const { review, fingerprint } = await proposedCorrection(tx, input);
      return { ...review, fingerprint };
    }, { timeout: 15_000 });
  }

  static async approve(input: CorrectionInput, approvedBy: string, reason: string, confirmed: boolean,
    options?: { fingerprint: string; tx: Prisma.TransactionClient }) {
    if (!confirmed || reason.trim().length < 10) throw new Error("Confirm the reviewed accounting treatment and record the reason.");
    const approve = async (tx: Prisma.TransactionClient) => {
      const preview = await proposedCorrection(tx, input);
      if (options && options.fingerprint !== preview.fingerprint) throw new Error("The invoice, draft or payments changed after review. Preview the correction again.");
      const blockers = preview.review.findings.filter(({ severity }) => severity !== "Warning");
      if (blockers.length) throw new InvoiceComplianceError(blockers);
      return tx.invoiceCorrectionApproval.create({
        data: { ...input, fingerprint: preview.fingerprint, reason: reason.trim(), approvedBy },
        select: { id: true },
      });
    };
    return options ? approve(options.tx) : db.$transaction(approve, { timeout: 15_000 });
  }

  static async issue(approvalId: string, expectedMethod?: "Replacement" | "CreditNoteAndReplacement", transaction?: InvoiceTransaction) {
    const issue = async (context: InvoiceTransaction) => {
      const { tx } = context;
      const approval = await tx.invoiceCorrectionApproval.findUniqueOrThrow({ where: { id: approvalId } });
      if (approval.consumedAt) {
        const existing = await tx.invoiceCorrection.findUniqueOrThrow({ where: { originalId: approval.originalId } });
        if (existing.replacementId !== approval.draftId || (expectedMethod && Boolean(existing.creditNoteId) !== (expectedMethod === "CreditNoteAndReplacement"))) {
          throw new Error("The approval belongs to a different correction.");
        }
        return existing;
      }
      const { original, draft, rootId, paid, review, payments, originalHash, fingerprint } = await proposedCorrection(tx, approval);
      if (expectedMethod && expectedMethod !== review.method) throw new Error("Use the method approved for this correction.");
      if (approval.fingerprint !== fingerprint) throw new Error("The invoice, draft or payments changed after approval. Review the correction again.");
      const now = new Date();
      const reference = `${original.invoiceNumber} du ${dateKey(original.issueDate)}`;
      let creditNoteId: string | null = null;
      if (paid > 0) {
        const { id, createdAt, updatedAt, legalSnapshot, pdfSha256, sequenceNumber, pdfUrl, ...fields } = await tx.invoice.findUniqueOrThrow({ where: { id: draft.id } });
        const credit = await tx.invoice.create({
          data: {
            ...fields, draftReference: null, invoiceNumber: `DRAFT-${randomUUID()}`, correctionRootId: rootId, kind: "CreditNote",
            subtotal: -draft.subtotal, taxAmount: -draft.taxAmount, total: -draft.total,
            notes: null,
            items: { create: draft.items.map(({ description, quantity, unitPrice, discount, taxRate, total, position, billingCategory, performanceDate, approvalEvidence }) => ({
              description, quantity, unitPrice, discount, taxRate, total: -total, position, billingCategory, performanceDate, approvalEvidence,
            })) },
          },
          include: invoiceInclude,
        });
        const issuedCredit = await InvoiceIssuanceService.finalize(credit, context, `Avoir intégral relatif à la facture n° ${reference}`, now);
        creditNoteId = issuedCredit.id;
      }
      const replacement = await InvoiceIssuanceService.finalize({ ...draft, kind: "Replacement" }, context, creditNoteId
        ? `Facture de remplacement de la facture n° ${reference}, après émission d’un avoir intégral.`
        : `Annule et remplace la facture n° ${reference}`, now, original.id);
      const paymentStatus = paid > 0 ? calculateInvoicePaymentStatus(replacement.total, paid, replacement.dueDate, "Issued").status : "Issued";
      const status = paymentStatus === "Overdue" ? "PartiallyPaid" : paymentStatus;
      await tx.invoice.update({
        where: { id: replacement.id },
        data: { kind: "Replacement", correctionRootId: rootId, status, paymentDate: status === "Paid" ? payments.at(-1)?.paymentDate : null },
      });
      await tx.invoice.update({ where: { id: original.id }, data: { status: "Superseded" } });
      await tx.invoiceCorrectionApproval.update({ where: { id: approval.id }, data: { consumedAt: now } });
      return tx.invoiceCorrection.create({ data: {
        originalId: original.id, replacementId: replacement.id, creditNoteId, approvedBy: approval.approvedBy,
        reason: approval.reason, paymentEvidence: JSON.stringify({ rootId, paid, payments, originalHash, method: review.method }),
      } });
    };
    return transaction ? issue(transaction) : invoiceTransaction(issue);
  }

  static history(invoiceId: string) {
    return db.invoiceCorrection.findMany({
      where: { OR: [{ originalId: invoiceId }, { replacementId: invoiceId }, { creditNoteId: invoiceId }] },
      orderBy: { createdAt: "asc" },
      select: {
        id: true, reason: true, createdAt: true, approvedBy: true,
        original: { select: { id: true, invoiceNumber: true, issueDate: true } },
        creditNote: { select: { id: true, invoiceNumber: true, issueDate: true } },
        replacement: { select: { id: true, invoiceNumber: true, issueDate: true } },
      },
    });
  }
}
