import db from "@/lib/db";
import { PaymentInput } from "@/schemas";
import { calculateInvoicePaymentStatus, roundMoney } from "@/lib/financial";
import type { Prisma } from "@prisma/client";
import { invoiceTransaction } from "./invoice-record";
import { dateKey, frenchDate } from "@/lib/invoice-compliance";
import { BillFlowActionError } from "@/lib/mcp/mutations";

export class PaymentService {
  /**
   * Records a payment against an invoice and updates invoice status accordingly
   */
  static async recordPayment(data: PaymentInput & { currency?: string }, transaction?: Prisma.TransactionClient) {
    const paymentAmount = roundMoney(data.amount);
    const paymentDate = new Date(data.paymentDate);

    const record = async (tx: Prisma.TransactionClient) => {
      const invoice = await tx.invoice.findUnique({
        where: { id: data.invoiceId },
        include: { payments: true, correctionRoot: { include: { payments: true } } },
      });

      if (!invoice) throw new Error("Invoice not found");
      if (invoice.isArchived || ["Draft", "Cancelled", "Superseded"].includes(invoice.status) || invoice.kind === "CreditNote") {
        throw new Error("Choose an active issued invoice to record a payment.");
      }
      if (data.currency && data.currency !== invoice.currency) throw new BillFlowActionError(`Record the payment in the invoice currency (${invoice.currency}).`);
      if (!dateKey(paymentDate) || dateKey(paymentDate) > frenchDate() || !Number.isSafeInteger(Math.round(paymentAmount * 100)) || paymentAmount <= 0) {
        throw new BillFlowActionError("Enter a positive payment amount and the actual date received, on or before today.");
      }
      const ledger = invoice.correctionRoot ?? invoice;
      const existingPaid = ledger.payments.reduce((sum, p) => sum + p.amount, 0);
      const newTotalPaid = roundMoney(existingPaid + paymentAmount);
      if (newTotalPaid > invoice.total) throw new BillFlowActionError("The payment must fit within the invoice’s remaining balance.");
      if (data.reference && ledger.payments.some(({ reference }) => reference === data.reference)) {
        throw new Error("That payment reference is already recorded.");
      }
      if (data.reference && await tx.contractAdvanceReceipt.findUnique({ where: { reference: data.reference } })) {
        throw new Error("That payment reference already belongs to a verified contractual advance.");
      }

      // Create payment
      const payment = await tx.payment.create({
        data: {
          invoiceId: ledger.id,
          amount: paymentAmount,
          paymentDate,
          paymentMethod: data.paymentMethod,
          reference: data.reference || null,
          notes: data.notes || null,
        },
      });

      // Recalculate status
      const paymentStatus = calculateInvoicePaymentStatus(
        invoice.total,
        newTotalPaid,
        invoice.dueDate,
        invoice.status
      );

      // Update invoice status and paymentDate if fully paid
      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          status: paymentStatus.status === "Overdue" && newTotalPaid > 0 ? "PartiallyPaid" : paymentStatus.status,
          paymentDate: paymentStatus.status === "Paid" ? paymentDate : invoice.paymentDate,
        },
      });

      return payment;
    };
    return transaction ? record(transaction) : invoiceTransaction(({ tx }) => record(tx));
  }

  static async deletePayment(paymentId: string) {
    return db.$transaction(async (tx) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: { invoice: { include: { payments: true } } },
      });

      if (!payment) throw new Error("Payment not found");
      if (payment.invoice.billingMode === "AdvancePayment") throw new Error("Review the linked contractual advance before changing its reconciled receipt.");
      if (payment.invoice.isArchived) throw new Error("Restore the invoice before changing its payments.");
      if (payment.invoice.status === "Superseded") throw new Error("This payment is part of an approved correction and must be retained.");

      // Delete payment
      await tx.payment.delete({
        where: { id: paymentId },
      });

      // Recalculate remaining payments
      const remainingPayments = payment.invoice.payments.filter((p) => p.id !== paymentId);
      const newPaidTotal = roundMoney(remainingPayments.reduce((sum, p) => sum + p.amount, 0));

      const newStatus = calculateInvoicePaymentStatus(
        payment.invoice.total,
        newPaidTotal,
        payment.invoice.dueDate,
        payment.invoice.status
      );

      await tx.invoice.update({
        where: { id: payment.invoiceId },
        data: {
          status: newStatus.status,
          paymentDate: newStatus.status === "Paid" ? payment.invoice.paymentDate : null,
        },
      });

      return { success: true };
    });
  }

  /**
   * Updates the payment date ("got paid at") for a specific payment and keeps invoice in sync
   */
  static async updatePaymentDate(paymentId: string, paymentDateInput: string | Date, transaction?: Prisma.TransactionClient) {
    const paymentDate = new Date(paymentDateInput);
    if (!dateKey(paymentDate) || dateKey(paymentDate) > frenchDate()) {
      throw new BillFlowActionError("Enter the actual payment date, on or before today.");
    }

    const update = async (tx: Prisma.TransactionClient) => {
      const payment = await tx.payment.findUnique({
        where: { id: paymentId },
        include: {
          invoice: {
            include: {
              payments: { orderBy: { paymentDate: "desc" } },
            },
          },
        },
      });

      if (!payment) throw new Error("Payment not found");
      if (payment.invoice.billingMode === "AdvancePayment") throw new Error("Review the linked contractual advance before changing its reconciled receipt.");
      if (payment.invoice.isArchived) throw new Error("Restore the invoice before changing its payments.");
      if (["Cancelled", "Superseded"].includes(payment.invoice.status)) {
        throw new BillFlowActionError("Review the archived financial history for this invoice. Its cancelled or superseded payment entries retain their original receipt dates.");
      }

      const updatedPayment = await tx.payment.update({
        where: { id: paymentId },
        data: { paymentDate },
      });

      if (payment.invoice.status === "Paid") {
        const latest = payment.invoice.payments.reduce((date, entry) =>
          entry.id !== paymentId && entry.paymentDate > date ? entry.paymentDate : date, paymentDate);
        await tx.invoice.update({
          where: { id: payment.invoiceId },
          data: { paymentDate: latest },
        });
      }

      return updatedPayment;
    };
    return transaction ? update(transaction) : invoiceTransaction(({ tx }) => update(tx));
  }

  static async getPayments(invoiceId?: string) {
    const invoice = invoiceId ? await db.invoice.findUnique({ where: { id: invoiceId }, select: { correctionRootId: true, kind: true } }) : null;
    if (invoice?.kind === "CreditNote") return [];
    return db.payment.findMany({
      where: invoiceId ? { invoiceId: invoice?.correctionRootId ?? invoiceId } : undefined,
      orderBy: { paymentDate: "desc" },
      include: {
        invoice: {
          include: { client: true },
        },
      },
    });
  }
}
