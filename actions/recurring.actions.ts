"use server";

import { requireAuth } from "@/lib/auth";
import { RecurringBillingService } from "@/services/recurring.service";
import { revalidatePath } from "next/cache";
import db from "@/lib/db";
import { RecurringScheduleFields } from "@/schemas";

export async function saveRecurringScheduleAction(input: unknown) {
  const user = await requireAuth();
  try {
    const schedule = RecurringScheduleFields.parse(input);
    await db.$transaction((tx) => RecurringBillingService.configure(tx, schedule, { id: user.id, source: "dashboard" }));
    revalidatePath("/recurring");
    revalidatePath(`/contracts/${schedule.contractId}`);
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not save this schedule." };
  }
}

export async function generateRecurringInvoiceAction(recurringId: string, force: boolean = false) {
  await requireAuth();
  try {
    const result = await RecurringBillingService.generateInvoice(recurringId, force);
    revalidatePath("/recurring");
    revalidatePath("/invoices");
    revalidatePath("/dashboard");
    return { success: true, result };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}

export async function generateAllDueInvoicesAction() {
  await requireAuth();
  try {
    const report = await RecurringBillingService.generateAllDueInvoices();
    revalidatePath("/recurring");
    revalidatePath("/invoices");
    revalidatePath("/dashboard");
    return { success: true, report };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}

export async function advanceRecurringScheduleAction(recurringId: string) {
  await requireAuth();
  try {
    const updated = await RecurringBillingService.advanceSchedule(recurringId);
    revalidatePath("/recurring");
    revalidatePath("/dashboard");
    return { success: true, updated };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}

