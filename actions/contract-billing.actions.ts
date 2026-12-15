"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requireAuth } from "@/lib/auth";
import { ContractAdvanceReceiptFields, HistoricalInstallmentFields, PrepareInstallmentFields } from "@/schemas";
import { InvoiceService } from "@/services/invoice.service";
import { getInstallmentPlan, reviewHistoricalInstallment } from "@/services/contract-billing.service";
import { cancelContractPaymentRequest, createContractPaymentRequest, recordContractAdvance } from "@/services/payment-request.service";
import db from "@/lib/db";

function failure(error: unknown) {
  const message = error instanceof z.ZodError ? error.issues[0]?.message : error instanceof Error ? error.message : null;
  return { success: false as const, error: message ?? "Unable to complete the billing operation." };
}

export async function previewInstallmentAction(contractId: string, periodDay: string) {
  await requireAuth();
  try { return { success: true as const, plan: await getInstallmentPlan(contractId, periodDay) }; }
  catch (error) { return failure(error); }
}

export async function prepareInstallmentAction(values: unknown) {
  await requireAuth();
  try {
    const { confirmed: _confirmed, ...data } = PrepareInstallmentFields.extend({ confirmed: z.literal(true) }).parse(values);
    const invoice = await InvoiceService.prepareInstallment(data);
    revalidatePath("/invoices");
    return { success: true as const, invoiceId: invoice.id };
  } catch (error) { return failure(error); }
}

export async function createContractPaymentRequestAction(invoiceId: string, confirmed: boolean) {
  const user = await requireAuth();
  try {
    z.literal(true).parse(confirmed);
    const request = await createContractPaymentRequest(invoiceId, { id: user.id, source: "dashboard" });
    revalidatePath(`/invoices/${invoiceId}`);
    return { success: true as const, id: request.id };
  } catch (error) { return failure(error); }
}

export async function recordContractAdvanceAction(id: string, values: unknown, confirmed: boolean) {
  const user = await requireAuth();
  try {
    z.literal(true).parse(confirmed);
    const receipt = ContractAdvanceReceiptFields.parse(values);
    const request = await recordContractAdvance(id, receipt, { id: user.id, source: "dashboard" });
    revalidatePath(`/invoices/${request.invoiceId}`);
    return { success: true as const, status: request.status };
  } catch (error) { return failure(error); }
}

export async function cancelContractPaymentRequestAction(id: string, confirmed: boolean) {
  const user = await requireAuth();
  try {
    z.literal(true).parse(confirmed);
    const request = await cancelContractPaymentRequest(id, { id: user.id, source: "dashboard" });
    revalidatePath(`/invoices/${request.invoiceId}`);
    revalidatePath(`/contracts/${request.contractId}`);
    revalidatePath("/recurring");
    return { success: true as const };
  } catch (error) { return failure(error); }
}

export async function reviewHistoricalInstallmentAction(values: unknown, confirmed: boolean) {
  const user = await requireAuth();
  try {
    z.literal(true).parse(confirmed);
    const data = HistoricalInstallmentFields.parse(values);
    await db.$transaction((tx) => reviewHistoricalInstallment(tx, data, { id: user.id, source: "dashboard" }));
    revalidatePath("/contracts", "layout");
    revalidatePath("/invoices", "layout");
    return { success: true as const };
  } catch (error) { return failure(error); }
}
