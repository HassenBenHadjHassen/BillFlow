import { z } from "zod";
import { roundMoney } from "./financial";

export const BILLING_MODES = ["Completed", "RecurringAdvance", "AdvancePayment"] as const;
export const BILLING_CATEGORIES = ["Installment", "AdditionalService", "SoftwareReimbursement", "ExpenseReimbursement", "OtherCharge"] as const;
export const INSTALLMENT_TREATMENTS = ["Partial", "Adjustment"] as const;
export const FREQUENCIES = ["Weekly", "Monthly", "Quarterly", "Yearly", "Custom"] as const;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}, "Enter a calendar date.");
const evidence = z.string().trim().min(10).max(2000);
const amount = z.number().finite().positive().max(999_999_999).refine((value) => roundMoney(value) === value);
const installment = z.object({
  offsetDays: z.number().int().min(0).max(365),
  clampToPeriodEnd: z.boolean().optional(),
  amount: amount.optional(),
  percentage: z.number().finite().positive().max(100).optional(),
}).strict();

export const RecurringTermsFields = z.object({
  frequency: z.enum(FREQUENCIES),
  effectiveFrom: day,
  periodDays: z.number().int().min(1).max(366).optional(),
  amount,
  installments: z.array(installment).min(1).max(31),
  billingMode: z.enum(["Completed", "RecurringAdvance"]),
  allowPaymentRequests: z.boolean(),
  requireServiceApproval: z.boolean(),
  allowAdditionalCharges: z.boolean(),
  contractEvidence: evidence,
  advanceEligibilityEvidence: evidence.optional(),
}).strict();

export const RecurringTermsSchema = RecurringTermsFields.superRefine((terms, ctx) => {
  const add = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  const calendar = ["Monthly", "Quarterly", "Yearly"].includes(terms.frequency);
  if (calendar && !terms.effectiveFrom.endsWith("-01")) add("effectiveFrom", "Calendar billing periods must start on the first of a month.");
  if (terms.frequency === "Custom" && !terms.periodDays) add("periodDays", "Enter the length of the custom billing period.");
  const minimumDays = { Weekly: 7, Monthly: 28, Quarterly: 89, Yearly: 365, Custom: terms.periodDays ?? 0 }[terms.frequency];
  if (terms.installments.some((slot, index) => (!slot.clampToPeriodEnd && slot.offsetDays >= minimumDays) ||
    (index > 0 && slot.offsetDays <= terms.installments[index - 1].offsetDays) ||
    (slot.amount === undefined) === (slot.percentage === undefined))) {
    add("installments", "Use unique dates in increasing order within every period and set one amount or percentage per installment.");
  }
  const defaults = terms.installments.map((slot) => defaultInstallment(terms.amount, slot));
  if (defaults.some((value) => value <= 0) || roundMoney(defaults.reduce((sum, value) => sum + value, 0)) !== terms.amount) {
    add("installments", "Installment defaults must add up to the recurring amount after rounding.");
  }
  if (terms.billingMode === "RecurringAdvance" && !terms.advanceEligibilityEvidence) {
    add("advanceEligibilityEvidence", "Record the contractual and legal basis for advance invoicing.");
  }
});

export type RecurringTerms = z.infer<typeof RecurringTermsSchema>;
export type BillingCategory = typeof BILLING_CATEGORIES[number];

export function readRecurringTerms(input: unknown) {
  const parsed = RecurringTermsSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export function addBillingDays(day: string, days: number) {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function defaultInstallment(total: number, slot: z.infer<typeof installment>) {
  return slot.amount ?? roundMoney(total * (slot.percentage ?? 0) / 100);
}

export function recurringPeriod(terms: RecurringTerms, asOf: string) {
  if (!day.safeParse(asOf).success || asOf < terms.effectiveFrom) return null;
  const months = { Monthly: 1, Quarterly: 3, Yearly: 12 }[terms.frequency as "Monthly" | "Quarterly" | "Yearly"];
  let start: string;
  let next: string;
  if (months) {
    const anchor = new Date(terms.effectiveFrom);
    const date = new Date(asOf);
    const elapsed = (date.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + date.getUTCMonth() - anchor.getUTCMonth();
    anchor.setUTCMonth(anchor.getUTCMonth() + Math.floor(elapsed / months) * months);
    start = anchor.toISOString().slice(0, 10);
    anchor.setUTCMonth(anchor.getUTCMonth() + months);
    next = anchor.toISOString().slice(0, 10);
  } else {
    const days = terms.frequency === "Weekly" ? 7 : terms.periodDays!;
    const elapsed = Math.floor((Date.parse(asOf) - Date.parse(terms.effectiveFrom)) / 86_400_000);
    start = addBillingDays(terms.effectiveFrom, Math.floor(elapsed / days) * days);
    next = addBillingDays(start, days);
  }
  const end = addBillingDays(next, -1);
  const installments = terms.installments.map((slot, index) => {
    const date = addBillingDays(start, slot.offsetDays);
    return { slot: index + 1, date: slot.clampToPeriodEnd && date > end ? end : date, amount: defaultInstallment(terms.amount, slot) };
  });
  return { start, end, installments };
}

export function billingAmounts(items: { billingCategory?: string | null; total: number }[]) {
  let installment = 0;
  let supplementary = 0;
  let unclassified = 0;
  for (const item of items) {
    if (item.billingCategory === "Installment") installment += item.total;
    else if (item.billingCategory) supplementary += item.total;
    else unclassified += item.total;
  }
  return { installment: roundMoney(installment), supplementary: roundMoney(supplementary), unclassified: roundMoney(unclassified) };
}

export function monthlyContractAmount(contract: { amount: number; billingFrequency: string; recurringInvoiceTerms?: unknown }) {
  const terms = readRecurringTerms(contract.recurringInvoiceTerms);
  const amount = terms?.amount ?? contract.amount;
  switch (terms?.frequency ?? contract.billingFrequency) {
    case "Weekly": return amount * 365.2425 / 7 / 12;
    case "Monthly": return amount;
    case "Quarterly": return amount / 3;
    case "Yearly": return amount / 12;
    case "Custom": return amount * 365.2425 / terms!.periodDays! / 12;
    default: return 0;
  }
}
