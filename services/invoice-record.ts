import type { Prisma } from "@prisma/client";
import db from "@/lib/db";
import {
  dateKey, frenchPaymentConditions, frenchPenaltyPeriod, invoiceVatLegend, isFrench, normalizeBillingPhone, registrationDigits, validateInvoice,
} from "@/lib/invoice-compliance";
import { PdfService, type InvoicePdfData } from "./pdf.service";
import { StorageService } from "./storage.service";

export type InvoiceTransaction = { tx: Prisma.TransactionClient; trackFile: (storagePath: string) => void };
export const itemOrder = [{ position: "asc" }, { createdAt: "asc" }] satisfies Prisma.InvoiceItemOrderByWithRelationInput[];
export const invoiceInclude = {
  client: true, issuer: true, contract: true, items: { orderBy: itemOrder },
  _count: { select: { payments: true } },
} satisfies Prisma.InvoiceInclude;
export type InvoiceRecord = Prisma.InvoiceGetPayload<{ include: typeof invoiceInclude }>;

export function isDraft(invoice: { status: string; issuedAt?: Date | null; source?: string | null; _count?: { payments: number } }) {
  return invoice.status === "Draft" && !invoice.issuedAt && !invoice._count?.payments;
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

export async function prepareInvoiceDocument(tx: Prisma.TransactionClient, record: InvoiceRecord, actualIssueDate?: string) {
  const { issuer, client, contract, items } = record;
  const invoice = {
    ...record,
    purchaseOrder: record.purchaseOrder ?? contract?.purchaseOrder,
    earlyDiscount: record.earlyDiscount ?? contract?.earlyDiscount,
    latePenaltyRate: record.latePenaltyRate ?? contract?.latePenaltyRate,
  };
  const draft = record.status === "Draft";
  const issueDay = dateKey(invoice.issueDate);
  const semester = issueDay.slice(0, 4) + (issueDay.slice(5, 7) < "07" ? "-01-01" : "-07-01");
  const period = issueDay ? await tx.invoicePenaltyPeriod.findUnique({ where: { startsOn: new Date(semester) } }) : null;
  const penalty = frenchPenaltyPeriod(invoice.issueDate, period ? [period] : []);
  const payment = issuer && isFrench(issuer.country) && client.customerType === "Business" ? frenchPaymentConditions(invoice, issuer, penalty) : null;
  const assignedClient = {
    ...client,
    siren: registrationDigits(client.siren) || (isFrench(client.country) ? registrationDigits(client.siret).slice(0, 9) : null),
    siret: registrationDigits(client.siret),
    phone: normalizeBillingPhone(client.phone, client.country),
  };
  const findings = validateInvoice({ invoice, issuer, client: { ...assignedClient, phone: client.phone }, items, penalty, actualIssueDate });
  if (contract && !contract.issuerId) {
    findings.push({ code: "contract_issuer_unknown", message: "Verify and assign the legal issuer on the linked contract.", severity: "Review" });
  } else if (contract?.issuerId && contract.issuerId !== issuer?.id) {
    findings.push({ code: "contract_issuer", message: "Use the legal entity named on the contract.", severity: "Error" });
  }
  if (contract?.latePenaltyRate != null && record.latePenaltyRate != null && contract.latePenaltyRate !== record.latePenaltyRate) {
    findings.push({ code: "contract_penalty_conflict", message: "The invoice late-payment rate conflicts with the contract. Verify the agreed clause.", severity: "Review" });
  }
  const data: InvoicePdfData = {
    invoice: {
      id: invoice.id, invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate, dueDate: invoice.dueDate,
      currency: invoice.currency, taxRate: invoice.taxRate, taxAmount: invoice.taxAmount, subtotal: invoice.subtotal, total: invoice.total,
      status: invoice.status, kind: invoice.kind, notes: invoice.notes, billingPeriodStart: invoice.billingPeriodStart,
      billingPeriodEnd: invoice.billingPeriodEnd, serviceDate: invoice.serviceDate, advancePaymentDate: invoice.advancePaymentDate,
      deliveryAddress: invoice.deliveryAddress, operationType: invoice.operationType, purchaseOrder: invoice.purchaseOrder,
      showUnitPrice: draft ? invoice.showUnitPrice : true,
    },
    company: issuer ? {
      companyName: issuer.companyName, legalName: issuer.legalName, legalForm: issuer.legalForm, country: issuer.country,
      address: issuer.address, billingAddress: issuer.billingAddress, city: issuer.city, postalCode: issuer.postalCode,
      siren: registrationDigits(issuer.siren), siret: registrationDigits(issuer.siret), registration: issuer.registration,
      shareCapital: issuer.shareCapital, vatNumber: issuer.vatNumber, email: issuer.email, phone: normalizeBillingPhone(issuer.phone, issuer.country),
      bankName: issuer.bankName, iban: issuer.iban, bic: issuer.bic, logo: issuer.logo,
    } : { companyName: "Émetteur à confirmer" },
    client: {
      companyName: assignedClient.companyName, contactName: assignedClient.contactName, address: assignedClient.address,
      billingAddress: assignedClient.billingAddress, city: assignedClient.city, postalCode: assignedClient.postalCode, country: assignedClient.country,
      siren: assignedClient.siren, siret: assignedClient.siret, vatNumber: assignedClient.vatNumber, email: assignedClient.email, phone: assignedClient.phone,
    },
    items: items.map(({ description, quantity, unitPrice, discount, taxRate, total }) => ({ description, quantity, unitPrice, discount, taxRate, total })),
    contract: contract && { title: contract.title, contractNumber: contract.contractNumber },
    legal: {
      vatLegend: invoiceVatLegend(invoice),
      conditions: [...(payment?.conditions ?? []), ...(invoice.vatOnDebits ? ["Option pour le paiement de la taxe d’après les débits"] : [])],
    },
  };
  return { data, findings, payment, vatTreatment: invoice.vatTreatment, clientType: client.customerType };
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
