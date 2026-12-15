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

export async function pendingAdvanceReceipts(tx: Pick<Prisma.TransactionClient, "contractAdvanceReceipt">, range?: { gte?: Date; lte?: Date }) {
  const receipts = await tx.contractAdvanceReceipt.findMany({
    where: { receivedOn: range, paymentRequest: { invoice: { issuedAt: null } } },
    select: { amount: true, receivedOn: true, paymentRequest: {
      select: { snapshot: true, invoice: { select: { client: { select: { companyName: true } } } } },
    } },
  });
  return receipts.map(({ amount, receivedOn, paymentRequest }) => {
    const { currency } = (paymentRequest.snapshot as unknown as InvoicePdfData).invoice;
    return { amount, paymentDate: receivedOn, invoice: { currency, client: paymentRequest.invoice.client } };
  });
}
