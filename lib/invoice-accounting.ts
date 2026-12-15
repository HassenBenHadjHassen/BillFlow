import type { Prisma } from "@prisma/client";
import { calculateInvoicePaymentStatus } from "./financial";
import type { InvoicePdfData } from "@/services/pdf.service";

export const revenueInvoices = {
  correctionRootId: null,
  status: { notIn: ["Draft", "Cancelled"] },
  OR: [{ isArchived: false }, { status: "Superseded" }],
} satisfies Prisma.InvoiceWhereInput;

export function invoiceLedgerStatus(invoice: { total: number; dueDate: Date; status: string }, paid: number) {
  return calculateInvoicePaymentStatus(invoice.total, paid, invoice.dueDate, invoice.status === "Superseded" ? "Sent" : invoice.status);
}

export async function pendingAdvanceReceipts(tx: Pick<Prisma.TransactionClient, "contractPaymentRequest">, range?: { gte?: Date; lte?: Date }) {
  const requests = await tx.contractPaymentRequest.findMany({
    where: { receiptDate: { ...range, not: null }, invoice: { issuedAt: null } },
    select: { receiptDate: true, snapshot: true, invoice: { select: { client: { select: { companyName: true } } } } },
  });
  return requests.map(({ snapshot, receiptDate, invoice }) => {
    const { total, currency } = (snapshot as unknown as InvoicePdfData).invoice;
    return { amount: total, paymentDate: receiptDate!, invoice: { currency, client: invoice.client } };
  });
}
