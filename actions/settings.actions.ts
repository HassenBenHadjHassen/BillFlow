"use server";

import { requireAuth } from "@/lib/auth";
import { CompanySettingsSchema } from "@/schemas";
import db from "@/lib/db";
import { applyConfiguration, ConfigurationProposal } from "@/services/invoice-configuration.service";
import { revalidatePath } from "next/cache";

export async function updateCompanySettingsAction(formData: unknown) {
  const user = await requireAuth();
  const parse = CompanySettingsSchema.safeParse(formData);
  if (!parse.success) {
    return { success: false, error: parse.error.errors[0]?.message || "Validation failed" };
  }

  try {
    const proposal = ConfigurationProposal.parse({ action: "update_application_settings", changes: parse.data });
    await db.$transaction((tx) => applyConfiguration(tx, proposal, { id: user.id, source: "dashboard" }));
    revalidatePath("/settings");
    revalidatePath("/dashboard");
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}

export async function saveBillingPreferencesAction(input: unknown) {
  const user = await requireAuth();
  try {
    const proposal = ConfigurationProposal.parse({ action: "set_billing_preferences", scope: input });
    await db.$transaction((tx) => applyConfiguration(tx, proposal, { id: user.id, source: "dashboard" }));
    revalidatePath("/invoices/new");
    revalidatePath("/settings");
    if (proposal.action === "set_billing_preferences" && proposal.scope.level === "client") revalidatePath(`/clients/${proposal.scope.id}`);
    if (proposal.action === "set_billing_preferences" && proposal.scope.level === "contract") revalidatePath(`/contracts/${proposal.scope.id}`);
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not save invoice preferences." };
  }
}

export async function archiveIssuerAction(issuerId: string, evidence: string) {
  const user = await requireAuth();
  try {
    const proposal = ConfigurationProposal.parse({ action: "archive_invoice_issuer", issuerId, evidence });
    await db.$transaction((tx) => applyConfiguration(tx, proposal, { id: user.id, source: "dashboard" }));
    revalidatePath("/settings");
    revalidatePath("/invoices/new");
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not archive this issuer." };
  }
}
