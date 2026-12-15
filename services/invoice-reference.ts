import type { Prisma } from "@prisma/client";
import { BillFlowActionError } from "@/lib/mcp/mutations";

const referenceState = {
  id: true, invoiceNumber: true, draftReference: true, source: true, status: true, isArchived: true, issueDate: true,
  issuedAt: true, sequenceNumber: true, sentAt: true, legalSnapshot: true, pdfSha256: true, paymentDate: true,
} satisfies Prisma.InvoiceSelect;

type ReferenceState = Prisma.InvoiceGetPayload<{ select: typeof referenceState }>;

// Keep this predicate in sync with prisma/invoice-reference-lifecycle-upgrade.sql.
export function isProvisionalReference(invoice: ReferenceState) {
  return invoice.source === "Generated" && invoice.invoiceNumber === invoice.draftReference &&
    ["Draft", "Cancelled"].includes(invoice.status) && invoice.issuedAt === null && invoice.sequenceNumber === null &&
    invoice.sentAt === null && invoice.legalSnapshot === null && invoice.pdfSha256 === null && invoice.paymentDate === null;
}

export async function reservedReferences(tx: Prisma.TransactionClient, number: string, options: { prefix?: boolean; excludeId?: string; legalOnly?: boolean } = {}) {
  const records = await tx.invoice.findMany({
    where: { id: { not: options.excludeId }, invoiceNumber: options.prefix ? { startsWith: number } : number },
    select: referenceState,
  });
  return records.filter((row) => !isProvisionalReference(row) ||
    (!options.legalOnly && !row.isArchived && row.status !== "Cancelled"));
}

export async function requireAvailableReference(tx: Prisma.TransactionClient, invoiceNumber: string, excludeId?: string) {
  const [record] = await reservedReferences(tx, invoiceNumber, { excludeId });
  if (!record) return;
  throw new BillFlowActionError(isProvisionalReference(record)
    ? `An active draft already uses “${invoiceNumber}”. Rename that draft or choose another reference.`
    : `An invoice already holds “${invoiceNumber}”. Choose a different reference to preserve its numbering history.`);
}
