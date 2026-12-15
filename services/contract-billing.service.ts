import type { Prisma } from "@prisma/client";
import db from "@/lib/db";
import { addBillingDays, billingAmounts, readRecurringTerms, recurringPeriod } from "@/lib/contract-billing";
import { calculateInvoiceTotals, roundMoney } from "@/lib/financial";
import { dateKey, frenchDate, type ComplianceFinding } from "@/lib/invoice-compliance";
import type { InvoiceRecord } from "./invoice-record";
import { auditConfiguration, type ConfigurationActor } from "./configuration-audit.service";
import type { HistoricalInstallmentFields } from "@/schemas";
import type { z } from "zod";
import { paymentRequestSummary, requestReceipts, type PaymentRequestSnapshot } from "./payment-request.service";

type PlannedContract = Pick<NonNullable<InvoiceRecord["contract"]>, "id" | "currency" | "recurringInvoiceTerms" |
  "startDate" | "endDate" | "status" | "isArchived" | "paymentTerms">;

function hasSeparateBillingSnapshot(snapshot: string | null) {
  try {
    return snapshot !== null && JSON.parse(snapshot)?.billing?.allocatesInstallment === false;
  } catch {
    return false;
  }
}

export async function installmentPlan(tx: Prisma.TransactionClient, contract: PlannedContract, day: string, excludeId?: string) {
  const terms = readRecurringTerms(contract.recurringInvoiceTerms);
  const period = terms && recurringPeriod(terms, day);
  if (!terms || !period) return null;
  const outsideContract = contract.isArchived || ["Draft", "Terminated"].includes(contract.status) ||
    period.end < dateKey(contract.startDate) || Boolean(contract.endDate && period.start > dateKey(contract.endDate));
  const found = await tx.invoice.findMany({
    where: {
      contractId: contract.id, id: { not: excludeId }, isArchived: false,
      status: { notIn: ["Draft", "Cancelled", "Superseded"] }, kind: { not: "CreditNote" },
      OR: [
        { billingPeriodStart: { lte: new Date(period.end) }, billingPeriodEnd: { gte: new Date(period.start) } },
        { installmentSlot: null, billingPeriodStart: null, issueDate: { gte: new Date(period.start), lte: new Date(period.end + "T23:59:59.999Z") } },
        { installmentReview: { periodStart: new Date(period.start) } },
      ],
    },
    select: { id: true, invoiceNumber: true, currency: true, subtotal: true, installmentSlot: true, installmentTreatment: true, legalSnapshot: true,
      billingPeriodStart: true, billingPeriodEnd: true, advanceInvoice: { select: { subtotal: true } },
      installmentReview: { select: { slot: true, amount: true, periodStart: true } },
      correctionRoot: { select: { installmentReview: { select: { slot: true, amount: true, periodStart: true } } } },
      items: { select: { billingCategory: true, total: true } } },
  });
  const invoices = found.map((invoice) => ({ ...invoice, installmentReview: invoice.installmentReview ?? invoice.correctionRoot?.installmentReview }))
    .filter(({ installmentReview }) => !installmentReview || dateKey(installmentReview.periodStart) === period.start);
  const reviewed = (invoice: typeof invoices[number]) => invoice.installmentReview && invoice.currency === contract.currency &&
    dateKey(invoice.installmentReview.periodStart) === period.start;
  const legacyToReview = invoices.filter((invoice) => !reviewed(invoice) && !hasSeparateBillingSnapshot(invoice.legalSnapshot) && (!invoice.items.length ||
    invoice.items.some((item) => !item.billingCategory) ||
    (invoice.installmentSlot !== null && (invoice.currency !== contract.currency ||
      dateKey(invoice.billingPeriodStart) !== period.start || dateKey(invoice.billingPeriodEnd) !== period.end ||
      !period.installments.some(({ slot }) => slot === invoice.installmentSlot)))))
    .map(({ id, invoiceNumber }) => ({ id, invoiceNumber }));
  const installments = period.installments.map((slot) => {
    const billed = invoices.filter((invoice) => reviewed(invoice) && invoice.installmentReview?.slot === slot.slot ||
      invoice.installmentSlot === slot.slot &&
      invoice.currency === contract.currency && dateKey(invoice.billingPeriodStart) === period.start &&
      dateKey(invoice.billingPeriodEnd) === period.end);
    const invoiced = roundMoney(billed.reduce((sum, invoice) =>
      sum + (reviewed(invoice) ? invoice.installmentReview!.amount :
        billingAmounts(invoice.items).installment - (invoice.advanceInvoice?.subtotal ?? 0)), 0));
    const closed = billed.some(({ installmentTreatment }) => installmentTreatment !== "Partial");
    const remaining = closed ? 0 : Math.max(0, roundMoney(slot.amount - invoiced));
    return { ...slot, invoiced, remaining, closed, invoices: billed.map(({ id, invoiceNumber }) => ({ id, invoiceNumber })) };
  });
  const totals = invoices.filter(({ currency }) => currency === contract.currency).map((invoice) => {
    const { items, subtotal, advanceInvoice, installmentReview } = invoice;
    if (reviewed(invoice) && installmentReview) return {
      installment: installmentReview.amount, supplementary: roundMoney(subtotal - installmentReview.amount), unclassified: 0,
    };
    if (!items.length) return { installment: 0, supplementary: 0, unclassified: subtotal };
    const amounts = billingAmounts(items);
    return { ...amounts, installment: roundMoney(amounts.installment - (advanceInvoice?.subtotal ?? 0)) };
  });
  const sum = (field: keyof typeof totals[number]) => roundMoney(totals.reduce((total, row) => total + row[field], 0));
  return {
    ...period, installments, outsideContract, legacyToReview, terms,
    contractCurrency: contract.currency, scheduledTotal: terms.amount,
    installmentInvoiced: sum("installment"), supplementaryInvoiced: sum("supplementary"),
    unclassifiedInvoiced: sum("unclassified"),
    remaining: roundMoney(installments.reduce((total, slot) => total + slot.remaining, 0)),
  };
}

export async function reviewHistoricalInstallment(tx: Prisma.TransactionClient, input: z.infer<typeof HistoricalInstallmentFields>, actor: ConfigurationActor) {
  const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: input.invoiceId }, include: {
    contract: true, items: true, installmentReview: true,
  } });
  const plan = invoice.contract && await installmentPlan(tx, invoice.contract, dateKey(input.periodDay), invoice.id);
  if (!plan || !invoice.contract || invoice.isArchived || ["Draft", "Cancelled", "Superseded"].includes(invoice.status) ||
      invoice.kind === "CreditNote" || invoice.installmentSlot || invoice.items.some(({ billingCategory }) => billingCategory) ||
      invoice.currency !== plan.contractCurrency || input.amount > invoice.subtotal || roundMoney(input.amount) !== input.amount ||
      (input.slot === null ? input.amount !== 0 : input.amount <= 0 || !plan.installments.some(({ slot, invoiced }) => slot === input.slot && invoiced === 0))) {
    throw new Error("Choose an unclassified historical invoice and verify its original installment, net amount and supporting evidence.");
  }
  const values = { periodStart: new Date(plan.start), slot: input.slot, amount: input.amount, evidence: input.evidence, reviewedBy: actor.id };
  const review = await tx.historicalInstallmentReview.upsert({ where: { invoiceId: invoice.id }, create: { invoiceId: invoice.id, ...values },
    update: { ...values, reviewedAt: new Date() } });
  await auditConfiguration(tx, actor, "review_historical_installment", invoice.id, invoice.installmentReview ?? {}, values);
  return review;
}

export async function getInstallmentPlan(contractId: string, day: string) {
  const contract = await db.contract.findUniqueOrThrow({ where: { id: contractId } });
  const plan = await installmentPlan(db, contract, day);
  if (!plan) throw new Error("Choose a date covered by reviewed recurring invoice terms.");
  const requests = await db.contractPaymentRequest.findMany({
    where: { contractId, installmentKey: { startsWith: installmentKey(contractId, plan.start, "") } },
    include: { receipts: requestReceipts }, orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const previewIssueDate = frenchDate();
  return { ...plan, contractId, clientId: contract.clientId, issuerId: contract.issuerId,
    vatTreatment: contract.vatTreatment, paymentMethod: contract.paymentMethod, paymentTerms: contract.paymentTerms,
    previewIssueDate, previewDueDate: addBillingDays(previewIssueDate, contract.paymentTerms),
    requests: requests.map((request) => ({ ...paymentRequestSummary(request), installmentKey: request.installmentKey,
      receiptDate: request.receipts.at(-1)?.receivedOn ?? null })) };
}

export function installmentKey(contractId: string, start: string, slot: number | "") {
  return `${contractId}:${start}:${slot}`;
}

export async function billingFindings(tx: Prisma.TransactionClient, invoice: InvoiceRecord, issueDay: string, replacingId?: string) {
  if (invoice.kind === "CreditNote") return [];
  const findings: ComplianceFinding[] = [];
  const add = (code: string, message: string, severity: ComplianceFinding["severity"] = "Error") => findings.push({ code, message, severity });
  const { contract, items } = invoice;
  const mode = invoice.billingMode ?? "Completed";
  const start = dateKey(invoice.billingPeriodStart);
  const end = dateKey(invoice.billingPeriodEnd);
  const service = dateKey(invoice.serviceDate);
  const advance = dateKey(invoice.advancePaymentDate);
  const terms = readRecurringTerms(contract?.recurringInvoiceTerms);
  const installments = items.filter(({ billingCategory }) => billingCategory === "Installment");
  const supplementary = items.filter(({ billingCategory }) => billingCategory && billingCategory !== "Installment");
  const scheduled = invoice.installmentSlot != null || installments.length > 0;
  const amounts = billingAmounts(items);
  if (scheduled && items.some(({ billingCategory }) => !billingCategory)) {
    add("unclassified_charge", "Classify each line when billing against reviewed recurring contract terms.");
  }
  const schedule = contract && scheduled && start ? await installmentPlan(tx, contract, start, replacingId ?? invoice.id) : null;
  const slot = schedule?.installments.find(({ slot }) => slot === invoice.installmentSlot);
  const prior = invoice.advanceInvoiceId ? await tx.invoice.findUnique({ where: { id: invoice.advanceInvoiceId }, include: {
    paymentRequests: { where: { status: "Paid" }, select: { id: true } },
  } }) : null;
  const netInstallment = roundMoney(amounts.installment - (prior?.subtotal ?? 0));
  const request = contract && start && slot ? await tx.contractPaymentRequest.findUnique({
    where: { activeInstallmentKey: installmentKey(contract.id, start, slot.slot) }, include: { receipts: requestReceipts },
  }) : null;
  if (Boolean(start) !== Boolean(end) || (start && end < start)) add("service_period", "Enter both dates of the billing period in order.");
  if (service > issueDay || advance > issueDay || items.some(({ performanceDate }) => dateKey(performanceDate) > issueDay)) {
    add("future_service", "Use the actual completion, delivery, expense or receipt date on or before issuance.");
  }
  if (mode === "Completed") {
    if (advance) add("advance_mode", "Choose the received advance mode and link the actual receipt before invoicing an advance.");
    if (!service && !(items.length && items.every(({ performanceDate }) => dateKey(performanceDate)))) {
      add("service_date", "Enter when the billed services were completed or goods delivered. Use the actual date on each line if they differ.");
    }
    if (terms?.requireServiceApproval && scheduled && !invoice.serviceApprovalEvidence?.trim()) {
      add("service_approval", "Record the client approval required by the contract for this installment.", "Review");
    }
  } else if (mode === "RecurringAdvance") {
    if (terms?.billingMode !== "RecurringAdvance" || !terms.advanceEligibilityEvidence ||
        invoice.client.customerType !== "Business" || (invoice.operationType && invoice.operationType !== "Services")) {
      add("advance_eligibility", "The linked B2B service contract requires reviewed contractual and legal evidence for advance invoicing. Review payment request eligibility.", "Review");
    }
    if (!scheduled || !slot) add("advance_installment", "Select the eligible contractual installment before issuing in advance.");
    if (slot && issueDay < slot.date) add("advance_installment_date", `Issue on or after the contractual installment date (${slot.date}).`);
    if (advance) add("advance_mode", "Use the received advance mode when issuing for an actual receipt.");
  } else if (mode === "AdvancePayment") {
    const snapshot = request?.snapshot as unknown as PaymentRequestSnapshot | undefined;
    const lastReceipt = request?.receipts.at(-1);
    if (request?.status === "PartiallyPaid" && request.invoiceId === invoice.id) {
      add("advance_partial_receipt", "Record the remaining advance when received, or review the partial receipt and any refund with your accountant before issuance.");
    } else if (request?.status !== "Paid" || request.invoiceId !== invoice.id || !lastReceipt ||
        request.receipts.some(({ evidence, reference }) => !evidence || !reference) || request.contractId !== invoice.contractId ||
        !advance || advance !== dateKey(lastReceipt.receivedOn) || invoice.total !== snapshot?.invoice?.total ||
        paymentRequestSummary(request).amountReceived !== invoice.total ||
        invoice.subtotal !== snapshot?.invoice?.subtotal || invoice.taxAmount !== snapshot?.invoice?.taxAmount ||
        invoice.currency !== snapshot?.invoice?.currency || invoice.issuerId !== snapshot?.issuerId ||
        invoice.clientId !== snapshot?.clientId || supplementary.length || !slot || invoice.advanceInvoiceId) {
      add("advance_receipt", "Link the evidenced receipt for this contractual advance and match its amount, scope and currency before issuance.");
    }
  } else {
    add("billing_mode", "Select a supported billing mode.");
  }
  if (scheduled) {
    if (!slot || schedule?.outsideContract || schedule?.start !== start || schedule?.end !== end ||
        contract?.currency !== invoice.currency || installments.length !== 1 || amounts.installment <= 0 ||
        (slot && (slot.date < dateKey(contract?.startDate) || Boolean(contract?.endDate && slot.date > dateKey(contract.endDate))))) {
      add("installment_schedule", "Choose a scheduled installment with its complete billing period, contract currency and one contractual line.");
    } else {
      if (schedule?.legacyToReview.length) add("historical_installment_review",
        `Review overlapping historical invoices before allocating this installment (${schedule.legacyToReview.map(({ invoiceNumber }) => invoiceNumber).join(", ")}).`, "Review");
      if (request && request.invoiceId !== invoice.id && request.invoiceId !== prior?.id) {
        const existing = await tx.invoice.findUnique({ where: { id: request.invoiceId }, select: { issuedAt: true } });
        if (!existing?.issuedAt) add("advance_reconciliation", "Use the draft linked to the open contractual payment request.");
        else if (request.receipts.length) add("advance_reconciliation", "Reconcile the issued advance on the final invoice.");
      }
      if (slot.closed && !(prior && netInstallment === 0 && slot.invoices.length === 1 && slot.invoices[0].id === prior.id)) {
        add("duplicate_installment", "This contractual installment has already been billed. Use a supplementary invoice for additional charges.");
      }
      if (netInstallment !== slot.remaining) {
        add("installment_deviation", `The contractual line differs from the remaining scheduled ${slot.remaining.toFixed(2)} ${invoice.currency}.`, "Warning");
      }
      if (invoice.installmentTreatment === "Partial" && (netInstallment <= 0 || netInstallment >= slot.remaining)) {
        add("installment_partial", "A partial installment must leave a positive scheduled balance.");
      }
      if ((netInstallment !== slot.remaining || invoice.installmentTreatment) &&
          (!invoice.installmentTreatment || !invoice.installmentEvidence)) {
        add("installment_approval", "Confirm a one-time adjustment or partial billing and record the client’s approval.", "Review");
      }
    }
  }
  if (request?.invoiceId === invoice.id && mode !== "AdvancePayment") {
    add("advance_reconciliation", request.receipts.length
      ? "Issue this draft as a received advance to reconcile its recorded receipts."
      : "Cancel the unpaid contractual payment request before issuing this invoice, or record the receipts to issue it as a received advance.");
  }
  if (terms && !terms.allowAdditionalCharges && supplementary.some(({ approvalEvidence }) => !approvalEvidence?.trim())) {
    add("additional_charge_terms", "The contract requires separate agreement for supplementary charges. Record that approval on each additional line.", "Review");
  }
  for (const [index, item] of items.entries()) {
    if (item.billingCategory && item.billingCategory !== "Installment") {
      const performed = dateKey(item.performanceDate);
      if ((!performed && !(mode === "Completed" && service)) || (!item.approvalEvidence && !invoice.serviceApprovalEvidence)) {
        add("supplementary_evidence", `Record the actual date and approval for line ${index + 1} on the line or with the invoice’s completion and approval details.`, "Review");
      }
    }
  }
  if (scheduled && contract && dateKey(invoice.dueDate) !== addBillingDays(issueDay, contract.paymentTerms)) {
    add("contract_due_date", `The deadline differs from the contract default (${addBillingDays(issueDay, contract.paymentTerms)}). Verify that the chosen date matches the agreed terms and legal limits.`, "Warning");
  }
  if (invoice.advanceInvoiceId) {
    const gross = calculateInvoiceTotals(items);
    if (mode !== "Completed" || !prior?.issuedAt || !prior.paymentRequests.length ||
        prior.status !== "Paid" || prior.billingMode !== "AdvancePayment" || prior.id === invoice.id ||
        prior.contractId !== invoice.contractId || prior.currency !== invoice.currency || prior.issuerId !== invoice.issuerId ||
        prior.installmentSlot !== invoice.installmentSlot || dateKey(prior.billingPeriodStart) !== start ||
        prior.vatTreatment !== invoice.vatTreatment || prior.taxRate !== installments[0]?.taxRate || netInstallment < 0 ||
        invoice.subtotal !== roundMoney(gross.subtotal - prior.subtotal) ||
        invoice.taxAmount !== roundMoney(gross.taxAmount - prior.taxAmount) ||
        invoice.total !== roundMoney(gross.total - prior.total) || invoice.taxAmount < 0) {
      add("advance_deduction", "Choose the paid advance invoice for this contract, issuer and installment.");
    }
  }
  return findings;
}
