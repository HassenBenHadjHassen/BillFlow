import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import db from "@/lib/db";
import { billingAmounts } from "@/lib/contract-billing";
import { dateKey, frenchDate, INVOICE_PAYMENT_LABELS, InvoiceComplianceError } from "@/lib/invoice-compliance";
import { roundMoney } from "@/lib/financial";
import { installmentKey, installmentPlan } from "./contract-billing.service";
import { auditConfiguration, type ConfigurationActor } from "./configuration-audit.service";
import { invoiceInclude, invoiceTransaction, isDraft, prepareInvoiceDocument, type InvoiceTransaction } from "./invoice-record";
import { InvoiceService } from "./invoice.service";
import { PdfService, type InvoicePdfData } from "./pdf.service";

type Receipt = { receivedOn: string; amount: number; reference: string; evidence: string };
export type PaymentRequestSnapshot = InvoicePdfData & { issuerId: string; clientId: string };

export async function createContractPaymentRequest(invoiceId: string, actor: ConfigurationActor, transaction?: InvoiceTransaction) {
  const create = async ({ tx }: InvoiceTransaction) => {
    const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: invoiceInclude });
    const existing = await tx.contractPaymentRequest.findUnique({ where: { invoiceId } });
    if (existing) return existing;
    const { contract } = invoice;
    if (!isDraft(invoice) || invoice.isArchived || !contract || !invoice.installmentSlot || invoice.advanceInvoiceId) {
      throw new Error("Choose an active draft with a contractual installment before requesting an advance.");
    }
    const plan = await installmentPlan(tx, contract, dateKey(invoice.billingPeriodStart));
    const slot = plan?.installments.find(({ slot }) => slot === invoice.installmentSlot);
    if (!plan?.terms.allowPaymentRequests || plan.outsideContract || !slot || slot.closed ||
        dateKey(invoice.billingPeriodStart) !== plan.start || dateKey(invoice.billingPeriodEnd) !== plan.end ||
        slot.date < dateKey(contract.startDate) || Boolean(contract.endDate && slot.date > dateKey(contract.endDate))) {
      throw new Error("Choose an open installment covered by reviewed contractual payment request terms.");
    }
    const key = installmentKey(contract.id, plan.start, slot.slot);
    const prior = await tx.contractPaymentRequest.findUnique({ where: { installmentKey: key } });
    if (prior) throw new Error("Choose the existing contractual payment request for this installment.");
    const today = frenchDate();
    const document = await prepareInvoiceDocument(tx, invoice, today);
    const required = new Set([
      "issuer_identity", "issuer_address", "issuer_unknown", "contract_issuer_unknown", "contract_issuer",
      "issuer_siren", "issuer_siret", "issuer_jurisdiction", "client_identity", "client_address", "client_type",
      "purchase_order", "purchase_order_applicability", "installment_schedule", "installment_approval",
      "installment_partial", "unclassified_charge", "duplicate_installment", "historical_installment_review",
      "line_items", "totals", "vat_treatment", "line_vat_rate", "line_vat_treatment", "exemption_basis", "reverse_charge_ids",
    ]);
    const blockers = document.findings.filter(({ code }) => required.has(code));
    if (blockers.length) throw new InvoiceComplianceError(blockers);
    const { data } = document;
    const installments = data.items.filter((_, index) => invoice.items[index].billingCategory === "Installment");
    const amount = billingAmounts(invoice.items).installment;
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
    const saved = await tx.contractPaymentRequest.create({ data: {
      invoiceId, contractId: contract.id, installmentKey: key, reference,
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
    const request = await tx.contractPaymentRequest.findUniqueOrThrow({ where: { id: requestId }, include: { invoice: true } });
    const snapshot = request.snapshot as unknown as PaymentRequestSnapshot;
    if (request.receiptDate) {
      if (dateKey(request.receiptDate) === dateKey(receipt.receivedOn) && request.receiptReference === receipt.reference &&
          request.receiptEvidence === receipt.evidence && snapshot.invoice.total === receipt.amount) return request;
      throw new Error("Choose a payment request without a recorded receipt.");
    }
    const day = dateKey(receipt.receivedOn);
    if (!isDraft(request.invoice) || request.invoice.isArchived || !day || day > frenchDate() ||
        snapshot.invoice.total !== receipt.amount || !receipt.reference.trim() || receipt.evidence.trim().length < 10 ||
        await tx.payment.findFirst({ where: { reference: receipt.reference } }) ||
        await tx.contractPaymentRequest.findFirst({ where: { receiptReference: receipt.reference } })) {
      throw new Error("Choose a verified, unreconciled receipt for the exact requested amount and actual payment date.");
    }
    const saved = await tx.contractPaymentRequest.update({ where: { id: requestId }, data: {
      receiptDate: new Date(day), receiptReference: receipt.reference, receiptEvidence: receipt.evidence,
    } });
    await InvoiceService.updateDraft(request.invoiceId, { billingMode: "AdvancePayment", advancePaymentDate: day }, context);
    await auditConfiguration(tx, actor, "record_contract_advance", requestId, {}, { ...receipt, invoiceId: request.invoiceId });
    return saved;
  };
  return transaction ? record(transaction) : invoiceTransaction(record);
}

export async function paymentRequestPdf(id: string) {
  const request = await db.contractPaymentRequest.findUniqueOrThrow({ where: { id } });
  const snapshot = request.snapshot as unknown as InvoicePdfData;
  const invoice = snapshot.invoice;
  return {
    reference: request.reference,
    pdf: await PdfService.generateInvoicePdf({ ...snapshot, invoice: { ...invoice,
      issueDate: new Date(invoice.issueDate), dueDate: new Date(invoice.dueDate),
      billingPeriodStart: invoice.billingPeriodStart ? new Date(invoice.billingPeriodStart) : null,
      billingPeriodEnd: invoice.billingPeriodEnd ? new Date(invoice.billingPeriodEnd) : null,
    } }, "paymentRequest"),
  };
}
