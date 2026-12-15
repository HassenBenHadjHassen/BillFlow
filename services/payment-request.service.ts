import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import db from "@/lib/db";
import { billingAmounts } from "@/lib/contract-billing";
import { dateKey, frenchDate, INVOICE_PAYMENT_LABELS, InvoiceComplianceError } from "@/lib/invoice-compliance";
import { roundMoney } from "@/lib/financial";
import { BillFlowActionError } from "@/lib/mcp/mutations";
import { installmentKey, installmentPlan } from "./contract-billing.service";
import { auditConfiguration, type ConfigurationActor } from "./configuration-audit.service";
import { invoiceInclude, invoiceTransaction, isDraft, prepareInvoiceDocument, type InvoiceTransaction } from "./invoice-record";
import { InvoiceService } from "./invoice.service";
import { PdfService, type InvoicePdfData } from "./pdf.service";

type Receipt = { receivedOn: string; amount: number; reference: string; evidence: string };
export type PaymentRequestSnapshot = InvoicePdfData & { issuerId: string; clientId: string };

export const requestReceipts = { orderBy: [{ receivedOn: "asc" }, { id: "asc" }] } satisfies Prisma.ContractPaymentRequest$receiptsArgs;

type RequestWithReceipts = Prisma.ContractPaymentRequestGetPayload<{ include: { receipts: true } }>;

export function paymentRequestSummary(request: RequestWithReceipts) {
  const { invoice } = request.snapshot as unknown as PaymentRequestSnapshot;
  const { id, invoiceId, contractId, status, reference, createdAt, cancelledAt, receipts } = request;
  const latest = receipts.at(-1);
  const amountReceived = roundMoney(receipts.reduce((total, receipt) => total + receipt.amount, 0));
  return { id, invoiceId, contractId, status, reference, createdAt, cancelledAt,
    total: invoice.total, currency: invoice.currency, amountReceived,
    receivedOn: latest?.receivedOn ?? null, receiptReference: latest?.reference ?? null };
}

export function advanceReconciliation(request: ReturnType<typeof paymentRequestSummary>) {
  const received = `${request.amountReceived.toFixed(2)} ${request.currency}`;
  if (request.status === "PartiallyPaid") {
    return `Payment request ${request.reference} has received ${received} of ${request.total.toFixed(2)} ${request.currency}. ` +
      "Review the receipts against the bank statement. Record the remaining amount if received, then review and issue the advance invoice. " +
      "If the advance is being refunded, ask your accountant to reconcile the refund against the original receipts.";
  }
  return `Payment request ${request.reference} has received ${received}. ` +
    "Review the recorded receipts and issue this draft as a received advance to reconcile them. " +
    "If the advance is being refunded, ask your accountant to reconcile the refund against the original receipts.";
}

export async function createContractPaymentRequest(invoiceId: string, actor: ConfigurationActor, transaction?: InvoiceTransaction) {
  const create = async ({ tx }: InvoiceTransaction) => {
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: invoiceInclude });
    const { contract } = invoice;
    if (!isDraft(invoice) || invoice.isArchived || !contract || !invoice.installmentSlot || invoice.advanceInvoiceId) {
      throw new Error("Choose an active draft with a contractual installment before requesting an advance.");
    }
    const existing = await tx.contractPaymentRequest.findFirst({ where: { invoiceId, status: { not: "Cancelled" } }, include: { receipts: requestReceipts } });
    if (existing) return existing;
    const plan = await installmentPlan(tx, contract, dateKey(invoice.billingPeriodStart));
    const slot = plan?.installments.find(({ slot }) => slot === invoice.installmentSlot);
    if (!plan?.terms.allowPaymentRequests || plan.outsideContract || !slot || slot.closed ||
        dateKey(invoice.billingPeriodStart) !== plan.start || dateKey(invoice.billingPeriodEnd) !== plan.end ||
        slot.date < dateKey(contract.startDate) || Boolean(contract.endDate && slot.date > dateKey(contract.endDate))) {
      throw new Error("Choose an open installment covered by reviewed contractual payment request terms.");
    }
    const key = installmentKey(contract.id, plan.start, slot.slot);
    const prior = await tx.contractPaymentRequest.findUnique({ where: { activeInstallmentKey: key } });
    if (prior) throw new Error("Choose the existing contractual payment request for this installment.");
    const today = frenchDate();
    const document = await prepareInvoiceDocument(tx, invoice, today);
    const required = new Set([
      "issuer_identity", "issuer_address", "issuer_unknown", "contract_issuer_unknown", "contract_issuer",
      "issuer_siren", "issuer_siret", "issuer_jurisdiction", "client_identity", "client_address", "client_type",
      "purchase_order", "installment_schedule", "installment_approval",
      "installment_partial", "unclassified_charge", "duplicate_installment", "historical_installment_review",
      "line_items", "totals", "vat_treatment", "line_vat_rate", "line_vat_treatment", "exemption_basis", "reverse_charge_ids",
    ]);
    const blockers = document.findings.filter(({ code }) => required.has(code));
    if (blockers.length) throw new InvoiceComplianceError(blockers);
    const { data } = document;
    const installments = data.items.filter((_, index) => invoice.items[index].billingCategory === "Installment");
    const amount = billingAmounts(invoice.items).installment;
    if (data.items.length !== installments.length) {
      throw new BillFlowActionError("Use a request draft containing only the contractual advance. Invoice supplementary charges separately when they qualify.");
    }
    if (installments.length !== 1 || amount <= 0 || !data.invoice.paymentMethod ||
        (data.invoice.paymentMethod === "BankTransfer" && !data.company.iban)) {
      throw new Error("Choose a positive contractual amount and enter the issuer’s approved payment details.");
    }
    const tax = roundMoney(amount * installments[0].taxRate / 100);
    const reference = `DP-${today.replaceAll("-", "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
    const snapshot: PaymentRequestSnapshot = {
      ...data,
      issuerId: document.issuerId!,
      clientId: invoice.clientId,
      invoice: { ...data.invoice, invoiceNumber: reference, issueDate: new Date(today), dueDate: new Date(slot.date),
        status: "PaymentRequest", installmentDate: slot.date, subtotal: amount, taxAmount: tax, total: roundMoney(amount + tax),
        serviceDate: null, advancePaymentDate: null, notes: "" },
      items: installments.map((item) => ({ ...item, description: `Versement contractuel ${slot.slot} — ${contract.title}` })),
      legal: { vatLegend: null, conditions: [
        "Document pro forma. Ce document n’est ni une facture ni un reçu de paiement.",
        `Paiement par ${INVOICE_PAYMENT_LABELS[data.invoice.paymentMethod] ?? data.invoice.paymentMethod} avec la référence ${reference}.`,
        `Délai de règlement prévu pour la facture : ${contract.paymentTerms} jours à compter de son émission.`,
      ] },
    };
    const saved = await tx.contractPaymentRequest.create({ include: { receipts: requestReceipts }, data: {
      invoiceId, contractId: contract.id, installmentKey: key, activeInstallmentKey: key, reference,
      snapshot: JSON.parse(JSON.stringify(snapshot)) as Prisma.InputJsonValue,
    } });
    await auditConfiguration(tx, actor, "create_contract_payment_request", saved.id, {}, {
      invoiceId, contractId: contract.id, reference, amount: snapshot.invoice.total, currency: invoice.currency,
    });
    return saved;
  };
  return transaction ? create(transaction) : invoiceTransaction(create);
}

export async function recordContractAdvance(requestId: string, receipt: Receipt, actor: ConfigurationActor, transaction?: InvoiceTransaction) {
  const record = async (context: InvoiceTransaction) => {
    const { tx } = context;
    const request = await tx.contractPaymentRequest.findUniqueOrThrow({ where: { id: requestId }, include: {
      invoice: { include: { _count: { select: { payments: true } } } }, receipts: requestReceipts,
    } });
    if (request.status === "Cancelled") throw new BillFlowActionError(`Payment request ${request.reference} is cancelled.`);
    const day = dateKey(receipt.receivedOn);
    const previous = await tx.contractAdvanceReceipt.findUnique({ where: { reference: receipt.reference } });
    if (previous?.paymentRequestId === requestId && dateKey(previous.receivedOn) === day &&
        previous.evidence === receipt.evidence && previous.amount === receipt.amount) return request;
    const { total, amountReceived } = paymentRequestSummary(request);
    const newTotal = roundMoney(amountReceived + receipt.amount);
    if (!isDraft(request.invoice) || request.invoice.isArchived || !day || day > frenchDate() ||
        request.status === "Paid" || receipt.amount <= 0 || roundMoney(receipt.amount) !== receipt.amount || newTotal > total ||
        !receipt.reference.trim() || receipt.evidence.trim().length < 10 || previous ||
        await tx.payment.findFirst({ where: { reference: receipt.reference } })) {
      throw new BillFlowActionError("Choose a verified receipt with a unique reference, an actual payment date and an amount within the request balance.");
    }
    const saved = await tx.contractPaymentRequest.update({ where: { id: requestId }, include: { receipts: requestReceipts }, data: {
      status: newTotal === total ? "Paid" : "PartiallyPaid",
      receipts: { create: { amount: receipt.amount, receivedOn: new Date(day), reference: receipt.reference, evidence: receipt.evidence } },
    } });
    await InvoiceService.updateDraft(request.invoiceId, { billingMode: "AdvancePayment", advancePaymentDate: dateKey(saved.receipts.at(-1)!.receivedOn) }, context);
    await auditConfiguration(tx, actor, "record_contract_advance", requestId, { status: request.status },
      { ...receipt, invoiceId: request.invoiceId, status: saved.status });
    return saved;
  };
  return transaction ? record(transaction) : invoiceTransaction(record);
}

export async function cancelContractPaymentRequest(requestId: string, actor: ConfigurationActor, transaction?: InvoiceTransaction) {
  const cancel = async ({ tx }: InvoiceTransaction) => {
    const request = await tx.contractPaymentRequest.findUnique({ where: { id: requestId }, include: {
      receipts: requestReceipts, invoice: { select: { issuedAt: true, _count: { select: { payments: true } } } },
    } });
    if (!request) throw new BillFlowActionError("Choose an existing contractual payment request.");
    if (request.status === "Cancelled") return request;
    if (request.status !== "Pending" || request.receipts.length) {
      throw new BillFlowActionError(request.invoice.issuedAt
        ? `Payment request ${request.reference} has recorded receipts. Review the invoice payment ledger and use Invoice corrections for any approved accounting adjustment.`
        : advanceReconciliation(paymentRequestSummary(request)));
    }
    if (request.invoice._count.payments) {
      throw new BillFlowActionError(`The invoice linked to ${request.reference} has recorded payments. Review its payment ledger and invoice corrections before cancelling the request.`);
    }
    const saved = await tx.contractPaymentRequest.update({ where: { id: requestId }, include: { receipts: requestReceipts },
      data: { status: "Cancelled", cancelledAt: new Date(), activeInstallmentKey: null } });
    await auditConfiguration(tx, actor, "cancel_contract_payment_request", saved.id,
      { status: request.status, activeInstallmentKey: request.activeInstallmentKey },
      { status: saved.status, invoiceId: saved.invoiceId, reference: saved.reference, cancelledAt: saved.cancelledAt, activeInstallmentKey: null });
    return saved;
  };
  return transaction ? cancel(transaction) : invoiceTransaction(cancel);
}

export async function paymentRequestPdf(id: string) {
  const request = await db.contractPaymentRequest.findUniqueOrThrow({ where: { id } });
  const snapshot = request.snapshot as unknown as InvoicePdfData;
  const invoice = snapshot.invoice;
  return {
    reference: request.reference,
    pdf: await PdfService.generateInvoicePdf({ ...snapshot, invoice: { ...invoice,
      status: request.status === "Cancelled" ? "Cancelled" : invoice.status,
      issueDate: new Date(invoice.issueDate), dueDate: new Date(invoice.dueDate),
      billingPeriodStart: invoice.billingPeriodStart ? new Date(invoice.billingPeriodStart) : null,
      billingPeriodEnd: invoice.billingPeriodEnd ? new Date(invoice.billingPeriodEnd) : null,
    }, ...(request.status === "Cancelled" && { legal: { vatLegend: null, conditions: [
      "Demande annulée. Aucun paiement ne doit être effectué au titre de cette demande.",
    ] } }) }, "paymentRequest"),
  };
}
