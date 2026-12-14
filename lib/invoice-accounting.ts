import type { Prisma } from "@prisma/client";
import { calculateInvoicePaymentStatus } from "./financial";

export const revenueInvoices = {
  correctionRootId: null,
  status: { notIn: ["Draft", "Cancelled"] },
  OR: [{ isArchived: false }, { status: "Superseded" }],
} satisfies Prisma.InvoiceWhereInput;

export function invoiceLedgerStatus(invoice: { total: number; dueDate: Date; status: string }, paid: number) {
  return calculateInvoicePaymentStatus(invoice.total, paid, invoice.dueDate, invoice.status === "Superseded" ? "Sent" : invoice.status);
}
