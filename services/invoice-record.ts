import type { Prisma } from "@prisma/client";
import db from "@/lib/db";
import {
  dateKey, explainIssuanceFinding, frenchPaymentConditions, frenchPenaltyPeriod, invoiceVatLegend, isFrench, normalizeBillingPhone, registrationDigits, resolveVatTreatment, validSiret, validateInvoice,
} from "@/lib/invoice-compliance";
import { PdfService, type InvoicePdfData } from "./pdf.service";
import { StorageService } from "./storage.service";
import { billingFindings } from "./contract-billing.service";
import { calculateInvoiceTotals } from "@/lib/financial";
import { readRecurringTerms, recurringPeriod } from "@/lib/contract-billing";
import { chooseIssuerId, effectiveBilling } from "@/lib/billing-preferences";
import { reservedReferences } from "./invoice-reference";

export type InvoiceTransaction = { tx: Prisma.TransactionClient; trackFile: (storagePath: string) => void };
export const itemOrder = [{ position: "asc" }, { createdAt: "asc" }] satisfies Prisma.InvoiceItemOrderByWithRelationInput[];
export const invoiceInclude = {
  client: true, issuer: true, contract: true, items: { orderBy: itemOrder },
  _count: { select: { payments: true } },
} satisfies Prisma.InvoiceInclude;
export type InvoiceRecord = Prisma.InvoiceGetPayload<{ include: typeof invoiceInclude }>;

export async function resolveDraftIssuer(
  tx: Prisma.TransactionClient, issuerId: string | null | undefined, contract: { issuerId: string | null } | null,
  client: { country: string | null; billingPreferences?: unknown }, allowDefault: boolean,
  defaultIssuerId?: string | null,
) {
  if (issuerId && contract?.issuerId && issuerId !== contract.issuerId) {
    throw new Error("Choose the issuer named on this contract, or review the contract’s issuer association.");
  }
  const selected = chooseIssuerId(issuerId, contract, allowDefault ? client : null, defaultIssuerId).value;
  if (!selected) return null;
  const issuer = await tx.invoiceIssuer.findFirst({ where: { id: selected, isArchived: false } });
  if (!issuer) throw new Error("Choose an active legal issuer.");
  return issuer;
}

export async function resolveInvoiceContext(tx: Prisma.TransactionClient, input: { clientId: string; contractId?: string | null; issuerId?: string | null }) {
  const [client, contract, application] = await Promise.all([
    tx.client.findFirst({ where: { id: input.clientId, isArchived: false } }),
    input.contractId ? tx.contract.findFirst({ where: { id: input.contractId, clientId: input.clientId, isArchived: false } }) : null,
    tx.companySettings.findFirst({ orderBy: { id: "asc" } }),
  ]);
  if (!client) throw new Error("Choose an active client.");
  if (input.contractId && !contract) throw new Error("Choose an active contract belonging to this client.");
  const issuer = await resolveDraftIssuer(tx, input.issuerId, contract, client, input.issuerId !== null, application?.defaultIssuerId);
  return { client, contract, issuer, application };
}

export function isDraft(invoice: { status: string; issuedAt?: Date | null; source?: string | null; _count?: { payments: number } }) {
  return invoice.status === "Draft" && invoice.source !== "Imported" && !invoice.issuedAt && !invoice._count?.payments;
}

export async function invoiceTransaction<T>(work: (transaction: InvoiceTransaction) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const storedPaths: string[] = [];
    try {
      return await db.$transaction((tx) => work({ tx, trackFile: (path) => storedPaths.push(path) }), { timeout: 20_000 });
    } catch (error) {
      await Promise.all(storedPaths.map((path) => StorageService.deleteFile(path)));
      const code = (error as { code?: string }).code;
      if (attempt >= 3 || !["P1008", "P2028", "P2034"].includes(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
}

export async function prepareInvoiceDocument(tx: Prisma.TransactionClient, record: InvoiceRecord, actualIssueDate?: string, replacingId?: string) {
  const { client, contract, items } = record;
  const issuer = record.issuer ?? (contract?.issuerId ? await tx.invoiceIssuer.findUnique({ where: { id: contract.issuerId } }) : null);
  const application = await tx.companySettings.findFirst({ orderBy: { id: "asc" } });
  const defaults = effectiveBilling({ client, contract, issuer, application,
    invoice: { ...record, vatTreatment: resolveVatTreatment(record.vatTreatment, record.vatNotice) } as Parameters<typeof effectiveBilling>[0]["invoice"] });
  const contractRateConflict = record.latePenaltyRate != null && (
    (contract?.latePenaltyRate != null && contract.latePenaltyRate !== record.latePenaltyRate) ||
    (contract?.latePenaltyBasis != null && contract.latePenaltyBasis !== "Fixed")
  );
  const invoice = {
    ...record,
    purchaseOrder: defaults.purchaseOrder.value,
    purchaseOrderRequired: defaults.purchaseOrderRequired.value,
    paymentMethod: defaults.paymentMethod.value,
    earlyDiscount: defaults.earlyDiscount.value,
    latePenaltyRate: contract?.latePenaltyBasis ? record.latePenaltyRate ?? contract.latePenaltyRate : defaults.latePenaltyRate.value,
    latePenaltyBasis: contractRateConflict || (contract && !contract.issuerId && !contract.latePenaltyBasis)
      ? "RequiresReview" : contract?.latePenaltyBasis,
    vatTreatment: defaults.vatTreatment.value,
    vatNotice: defaults.vatNotice.value,
    operationType: defaults.operationType.value ?? (contract ? "Services" : null),
  };
  const draft = record.status === "Draft";
  const issueDay = dateKey(invoice.issueDate);
  const semester = issueDay.slice(0, 4) + (issueDay.slice(5, 7) < "07" ? "-01-01" : "-07-01");
  const period = issueDay ? await tx.invoicePenaltyPeriod.findUnique({ where: { startsOn: new Date(semester) } }) : null;
  const penalty = frenchPenaltyPeriod(invoice.issueDate, period ? [period] : []);
  const payment = issuer && isFrench(issuer.country) && client.customerType === "Business" ? frenchPaymentConditions(invoice, issuer, penalty) : null;
  const assignedClient = {
    ...client,
    siren: registrationDigits(client.siren) || (isFrench(client.country) && validSiret(client.siret) ? registrationDigits(client.siret).slice(0, 9) : null),
    siret: registrationDigits(client.siret),
    phone: normalizeBillingPhone(client.phone, client.country),
  };
  const deduction = record.advanceInvoiceId ? await tx.invoice.findUnique({ where: { id: record.advanceInvoiceId } }) : null;
  const validatedInvoice = deduction ? { ...invoice, ...calculateInvoiceTotals(items) } : invoice;
  const findings = validateInvoice({ invoice: validatedInvoice, issuer, client: { ...assignedClient, phone: client.phone }, items, penalty,
    actualIssueDate, checkLegacyServiceDates: false });
  let nextInvoiceNumber: string | null = null;
  if (actualIssueDate) {
    findings.push(...await billingFindings(tx, { ...invoice, issuerId: issuer?.id ?? null }, actualIssueDate, replacingId));
    if (issuer?.cutoverApprovedAt) {
      const currentSequence = await tx.invoiceIssuer.findUniqueOrThrow({ where: { id: issuer.id },
        select: { lastIssueDate: true, sequenceNumber: true, sequencePrefix: true } });
      if (dateKey(currentSequence.lastIssueDate) > actualIssueDate) {
        findings.push({ code: "sequence_date", message: "The issue date precedes the last invoice in this issuer’s sequence.", severity: "Error" });
      } else {
        const nextNumber = `${currentSequence.sequencePrefix}-${String(currentSequence.sequenceNumber + 1).padStart(6, "0")}`;
        const conflicts = await reservedReferences(tx, nextNumber, { excludeId: record.id });
        if (conflicts.length) {
          findings.push({ code: "sequence_number", message: `The next legal invoice number (${nextNumber}) is reserved. Review the numbering series or rename the conflicting draft.`, severity: "Error" });
        } else nextInvoiceNumber = nextNumber;
      }
    }
  }
  if (contract && !contract.issuerId) {
    findings.push({ code: "contract_issuer_unknown", message: "Verify and assign the legal issuer on the linked contract.", severity: "Review" });
  } else if (contract?.issuerId && contract.issuerId !== issuer?.id) {
    findings.push({ code: "contract_issuer", message: "Use the legal entity named on the contract.", severity: "Error" });
  }
  if (contractRateConflict) {
    findings.push({ code: "contract_penalty_conflict", message: "The invoice late-payment rate conflicts with the contract. Verify the agreed clause.", severity: "Review" });
  }
  if (issuer?.isArchived) findings.push({ code: "issuer_archived", message: "Choose an active legal issuer before issuing this draft.", severity: "Error" });
  const recurringTerms = readRecurringTerms(contract?.recurringInvoiceTerms);
  const schedule = recurringTerms && recurringPeriod(recurringTerms, dateKey(invoice.billingPeriodStart));
  const contractualDate = schedule?.installments.find(({ slot }) => slot === invoice.installmentSlot)?.date;
  const data: InvoicePdfData = {
    invoice: {
      id: invoice.id, invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate, dueDate: invoice.dueDate,
      currency: invoice.currency, taxRate: invoice.taxRate, taxAmount: invoice.taxAmount, subtotal: invoice.subtotal, total: invoice.total,
      status: invoice.status, kind: invoice.kind, notes: invoice.notes, billingPeriodStart: invoice.billingPeriodStart,
      billingPeriodEnd: invoice.billingPeriodEnd, serviceDate: invoice.serviceDate, advancePaymentDate: invoice.advancePaymentDate,
      deliveryAddress: invoice.deliveryAddress, operationType: invoice.operationType, purchaseOrder: invoice.purchaseOrder,
      paymentMethod: invoice.paymentMethod,
      billingMode: invoice.billingMode,
      installmentDate: contractualDate,
      showUnitPrice: draft && !isFrench(issuer?.country) ? invoice.showUnitPrice : true,
    },
    company: issuer ? {
      companyName: issuer.companyName, legalName: issuer.legalName, legalForm: issuer.legalForm, country: issuer.country,
      address: issuer.address, billingAddress: issuer.billingAddress, city: issuer.city, postalCode: issuer.postalCode,
      siren: registrationDigits(issuer.siren), siret: registrationDigits(issuer.siret), registration: issuer.registration,
      shareCapital: issuer.shareCapital, vatNumber: issuer.vatNumber, email: issuer.email, phone: normalizeBillingPhone(issuer.phone, issuer.country),
      bankName: issuer.bankName, iban: issuer.iban, bic: issuer.bic, logo: issuer.logo, pdfTheme: defaults.pdfTheme.value,
    } : { companyName: "Émetteur à confirmer" },
    client: {
      companyName: assignedClient.companyName, contactName: assignedClient.contactName, address: assignedClient.address,
      billingAddress: assignedClient.billingAddress, city: assignedClient.city, postalCode: assignedClient.postalCode, country: assignedClient.country,
      siren: assignedClient.siren, siret: assignedClient.siret, vatNumber: assignedClient.vatNumber, email: assignedClient.email, phone: assignedClient.phone,
    },
    items: items.map(({ description, quantity, unitPrice, discount, taxRate, total, performanceDate }) =>
      ({ description, quantity, unitPrice, discount, taxRate, total, performanceDate: dateKey(performanceDate) || undefined })),
    contract: contract && { title: contract.title, contractNumber: contract.contractNumber },
    legal: {
      vatLegend: invoiceVatLegend(invoice),
      conditions: [...(payment?.conditions ?? []), ...(invoice.vatOnDebits ? ["Option pour le paiement de la taxe d’après les débits"] : [])],
      ...(deduction && { advanceDeduction: { number: deduction.invoiceNumber, subtotal: deduction.subtotal, tax: deduction.taxAmount, total: deduction.total } }),
    },
  };
  const issuanceFindings = actualIssueDate ? findings.map((finding) => {
    const explained = explainIssuanceFinding(finding);
    if (finding.code === "issue_date") explained.values = { issueDate: issueDay, actualIssueDate };
    if (finding.code === "service_date" || finding.code === "future_service") explained.values = {
      serviceDate: dateKey(record.serviceDate) || null, advancePaymentDate: dateKey(record.advancePaymentDate) || null, actualIssueDate,
    };
    if (finding.code === "due_date" || finding.code === "contract_due_date") explained.values = { dueDate: dateKey(record.dueDate), actualIssueDate };
    return explained;
  }) : findings;
  return { data, findings: issuanceFindings, nextInvoiceNumber, payment, issuerId: issuer?.id, vatTreatment: invoice.vatTreatment, clientType: client.customerType };
}

export async function persistInvoicePdf(record: InvoiceRecord, data: InvoicePdfData, { tx, trackFile }: InvoiceTransaction) {
  const pdf = await PdfService.generateAndSaveInvoicePdf(data);
  trackFile(pdf.storagePath);
  if (record.pdfUrl && isDraft(record)) {
    await tx.document.updateMany({ where: { invoiceId: record.id, type: "Invoice", fileUrl: record.pdfUrl }, data: { isArchived: true } });
  }
  await tx.document.create({ data: {
    name: pdf.name, type: "Invoice", fileUrl: pdf.fileUrl, storagePath: pdf.storagePath, fileSize: pdf.fileSize,
    mimeType: pdf.mimeType, clientId: record.clientId, contractId: record.contractId, invoiceId: record.id,
  } });
  return pdf;
}
