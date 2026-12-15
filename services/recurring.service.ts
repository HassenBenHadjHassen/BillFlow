import db from "@/lib/db";
import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { RecurringScheduleFields } from "@/schemas";
import { auditConfiguration, type ConfigurationActor } from "./configuration-audit.service";
import { addMonths, addYears, subDays, startOfDay, endOfDay } from "date-fns";
import { INVOICE_TAX_RATE } from "@/lib/invoice";
import { dateKey, frenchDate } from "@/lib/invoice-compliance";
import { InvoiceService } from "./invoice.service";
import { invoiceTransaction, type InvoiceTransaction } from "./invoice-record";

export interface RecurringGenerationResult {
  generated: boolean;
  invoiceId?: string;
  invoiceNumber?: string;
  reason?: string;
}

export class RecurringBillingService {
  static async configure(tx: Prisma.TransactionClient, input: z.infer<typeof RecurringScheduleFields>, actor: ConfigurationActor) {
    const { contractId, ...schedule } = RecurringScheduleFields.parse(input);
    const contract = await tx.contract.findFirst({ where: { id: contractId, isArchived: false }, include: { recurringBilling: true } });
    if (!contract) throw new Error("Choose an active contract.");
    if (schedule.active && contract.recurringInvoiceTerms) throw new Error("Choose the reviewed installment workflow for this contract.");
    const nextInvoiceDate = new Date(schedule.nextInvoiceDate);
    if (nextInvoiceDate < contract.startDate || (schedule.active && contract.endDate && nextInvoiceDate > contract.endDate)) {
      throw new Error("Choose a preparation date within the contract term.");
    }
    const data = { ...schedule, nextInvoiceDate, currency: contract.currency };
    const saved = await tx.recurringBilling.upsert({ where: { contractId }, create: { contractId, ...data }, update: data });
    await auditConfiguration(tx, actor, "configure_recurring_drafts", contractId, contract.recurringBilling ?? {}, data);
    return saved;
  }

  /**
   * Calculates the billing period start, end, and next date based on frequency
   */
  static calculatePeriod(currentDate: Date, frequency: string): {
    periodStart: Date;
    periodEnd: Date;
    nextDate: Date;
  } {
    const periodStart = startOfDay(new Date(currentDate));
    let nextDate: Date;
    let periodEnd: Date;

    if (frequency === "Quarterly") {
      nextDate = startOfDay(addMonths(periodStart, 3));
      periodEnd = endOfDay(subDays(nextDate, 1));
    } else if (frequency === "Yearly") {
      nextDate = startOfDay(addYears(periodStart, 1));
      periodEnd = endOfDay(subDays(nextDate, 1));
    } else {
      // Default: Monthly
      nextDate = startOfDay(addMonths(periodStart, 1));
      periodEnd = endOfDay(subDays(nextDate, 1));
    }

    return { periodStart, periodEnd, nextDate };
  }

  static async getRecurringConfigs() {
    return db.recurringBilling.findMany({
      orderBy: { nextInvoiceDate: "asc" },
      include: {
        contract: {
          include: {
            client: true,
          },
        },
      },
    });
  }

  static async advanceSchedule(recurringId: string) {
    const config = await db.recurringBilling.findUnique({
      where: { id: recurringId },
    });
    if (!config) throw new Error("Recurring schedule not found");

    const { nextDate } = this.calculatePeriod(config.nextInvoiceDate, config.frequency);
    return db.recurringBilling.update({
      where: { id: recurringId },
      data: {
        lastInvoiceDate: config.nextInvoiceDate,
        nextInvoiceDate: nextDate,
      },
    });
  }

  /**
   * Idempotently generates an invoice for a specific recurring billing configuration
   */
  static async generateInvoice(recurringId: string, force: boolean = false, transaction?: InvoiceTransaction, automatic = false): Promise<RecurringGenerationResult> {
    const database = transaction?.tx ?? db;
    const config = await database.recurringBilling.findUnique({
      where: { id: recurringId },
      include: { contract: { include: { client: true } } },
    });

    if (!config) {
      return { generated: false, reason: "Recurring billing configuration not found" };
    }

    if (!config.active || (automatic && !config.automaticDrafts)) {
      return { generated: false, reason: "Recurring configuration is inactive" };
    }

    const contract = config.contract;
    if (contract.recurringInvoiceTerms) {
      return { generated: false, reason: "Prepare this contract’s installments from its reviewed invoice schedule." };
    }
    if (contract.status !== "Active" || contract.isArchived || contract.client.isArchived) {
      return { generated: false, reason: `Contract is not Active (current status: ${contract.status})` };
    }

    const now = new Date();
    // Verify due date unless forced
    if (!force && new Date(config.nextInvoiceDate) > now) {
      return { generated: false, reason: "Invoice is not yet due" };
    }

    const { periodStart, periodEnd, nextDate } = this.calculatePeriod(
      config.nextInvoiceDate,
      config.frequency
    );

    // Check if contract has ended
    if (contract.endDate && periodStart > new Date(contract.endDate)) {
      await database.recurringBilling.updateMany({
        where: { id: config.id, updatedAt: config.updatedAt },
        data: { active: false },
      });
      return { generated: false, reason: "Contract end date has passed. Recurring billing deactivated." };
    }

    const generate = async (context: InvoiceTransaction) => {
      const { tx } = context;
      const claimed = await tx.recurringBilling.updateMany({
        where: { id: config.id, active: true, nextInvoiceDate: config.nextInvoiceDate, updatedAt: config.updatedAt,
          amount: config.amount, frequency: config.frequency, currency: config.currency, automaticDrafts: config.automaticDrafts,
          contract: { status: "Active", isArchived: false } },
        data: { lastInvoiceDate: periodStart, nextInvoiceDate: nextDate },
      });
      const existingInvoice = await tx.invoice.findFirst({
        where: {
          contractId: contract.id,
          correctionRootId: null,
          billingPeriodStart: {
            gte: startOfDay(periodStart),
            lte: endOfDay(periodStart),
          },
          billingPeriodEnd: {
            gte: startOfDay(periodEnd),
            lte: endOfDay(periodEnd),
          },
        },
      });

      if (existingInvoice) {
        return {
          generated: false,
          invoiceId: existingInvoice.id,
          invoiceNumber: existingInvoice.invoiceNumber,
          reason: `Invoice already exists for period (${existingInvoice.invoiceNumber})`,
        };
      }
      if (!claimed.count) return { generated: false, reason: "The billing schedule changed. Reload before generating another draft." };

      const issueDate = [frenchDate(now), dateKey(periodEnd)].sort()[1];
      const dueDate = new Date(issueDate);
      dueDate.setUTCDate(dueDate.getUTCDate() + contract.paymentTerms);

      // Create the invoice
      const invoice = await InvoiceService.createInvoice({
        clientId: contract.clientId,
        contractId: contract.id,
        issuerId: contract.issuerId,
        issueDate,
        dueDate: dueDate.toISOString(),
        currency: config.currency,
        billingPeriodStart: periodStart.toISOString(),
        billingPeriodEnd: periodEnd.toISOString(),
        notes: `Recurring billing for ${config.frequency.toLowerCase()} period: ${contract.title}`,
        operationType: "Services",
        purchaseOrder: contract.purchaseOrder,
        items: [
          {
            description: `${contract.title} - ${config.frequency} fee`,
            quantity: 1,
            unitPrice: config.amount,
            taxRate: contract.invoiceTaxRate ?? INVOICE_TAX_RATE,
          },
        ],
      }, { transaction: context });

      return {
        generated: true,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
      };
    };
    return transaction ? generate(transaction) : invoiceTransaction(generate);
  }

  /**
   * Generates all invoices currently due across all active contracts
   * Strictly idempotent: executing multiple times will never create duplicates
   */
  static async generateAllDueInvoices(automatic = false): Promise<{
    processed: number;
    generated: number;
    skipped: number;
    results: Array<{ contractTitle: string; result: RecurringGenerationResult }>;
  }> {
    const now = new Date();
    const dueConfigs = await db.recurringBilling.findMany({
      where: {
        active: true,
        ...(automatic && { automaticDrafts: true }),
        nextInvoiceDate: {
          lte: endOfDay(now),
        },
        contract: {
          status: "Active",
          isArchived: false,
        },
      },
      include: {
        contract: true,
      },
    });

    const results: Array<{ contractTitle: string; result: RecurringGenerationResult }> = [];
    let generatedCount = 0;
    let skippedCount = 0;

    for (const config of dueConfigs) {
      const res = await this.generateInvoice(config.id, false, undefined, automatic);
      results.push({
        contractTitle: config.contract.title,
        result: res,
      });

      if (res.generated) {
        generatedCount++;
      } else {
        skippedCount++;
      }
    }

    return {
      processed: dueConfigs.length,
      generated: generatedCount,
      skipped: skippedCount,
      results,
    };
  }
}
