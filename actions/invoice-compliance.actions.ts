"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAuth } from "@/lib/auth";
import db from "@/lib/db";
import { InvoiceFields, IssuerSchema, NumberingCutoverFields, PenaltyPeriodSchema } from "@/schemas";
import { InvoiceCorrectionService } from "@/services/invoice-correction.service";
import { InvoiceService } from "@/services/invoice.service";
import { applyIssuerMigration, previewIssuerMigration } from "@/services/issuer-configuration.service";
import { applyConfiguration, setFrenchDefault } from "@/services/invoice-configuration.service";

function failure(error: unknown) {
  return { success: false as const, error: error instanceof Error ? error.message : "The operation could not be completed." };
}

export async function previewLegacyIssuerAction(values: unknown) {
  await requireAuth();
  try {
    return { success: true as const, preview: await previewIssuerMigration(values) };
  } catch (error) {
    return failure(error);
  }
}

export async function applyLegacyIssuerAction(values: unknown, fingerprint: string, confirmed: boolean) {
  const user = await requireAuth();
  try {
    const result = await applyIssuerMigration(values, fingerprint, confirmed, { id: user.id, source: "dashboard" });
    revalidatePath("/settings");
    revalidatePath("/clients", "layout");
    revalidatePath("/invoices", "layout");
    return { success: true as const, ...result };
  } catch (error) {
    return failure(error);
  }
}

export async function setDefaultIssuerAction(id: string | null) {
  const user = await requireAuth();
  try {
    await db.$transaction((tx) => setFrenchDefault(tx, id, { id: user.id, source: "dashboard" }));
    revalidatePath("/settings");
    revalidatePath("/invoices/new");
    return { success: true as const };
  } catch (error) {
    return failure(error);
  }
}

export async function saveIssuerAction(id: string | null, values: unknown) {
  const user = await requireAuth();
  try {
    const data = IssuerSchema.parse(values);
    const evidence = "Dashboard issuer profile edit";
    const result = await db.$transaction((tx) => applyConfiguration(tx,
      id ? { action: "update_invoice_issuer", issuerId: id, changes: data, evidence }
        : { action: "create_invoice_issuer", profile: data, evidence }, { id: user.id, source: "dashboard" }));
    revalidatePath("/settings");
    revalidatePath("/invoices");
    return { success: true as const, id: result.id };
  } catch (error) {
    return failure(error);
  }
}


export async function approveCutoverAction(id: string, values: unknown) {
  const user = await requireAuth();
  try {
    const { confirmed: _confirmed, ...input } = NumberingCutoverFields.extend({ confirmed: z.literal(true) }).parse(values);
    await db.$transaction((tx) => applyConfiguration(tx, { action: "approve_numbering_cutover", issuerId: id, ...input },
      { id: user.id, source: "dashboard" }));
    revalidatePath("/settings");
    return { success: true as const };
  } catch (error) {
    return failure(error);
  }
}

export async function savePenaltyPeriodAction(values: unknown) {
  const user = await requireAuth();
  try {
    const input = PenaltyPeriodSchema.parse(values);
    await db.$transaction((tx) => applyConfiguration(tx, { action: "create_payment_rate_period", period: input, evidence: input.sourceUrl },
      { id: user.id, source: "dashboard" }));
    revalidatePath("/settings");
    return { success: true as const };
  } catch (error) {
    return failure(error);
  }
}

export async function editInvoiceDraftAction(id: string, values: unknown) {
  const user = await requireAuth();
  try {
    const draft = await InvoiceService.updateDraft(id, InvoiceFields.partial().parse(values), undefined, { id: user.id, source: "dashboard" });
    revalidatePath(`/invoices/${id}`);
    revalidatePath("/invoices");
    return { success: true as const, pdfUrl: draft.pdfUrl };
  } catch (error) {
    return failure(error);
  }
}

export async function previewCorrectionAction(originalId: string, draftId: string) {
  await requireAuth();
  try {
    return { success: true as const, preview: await InvoiceCorrectionService.preview({ originalId, draftId }) };
  } catch (error) {
    return failure(error);
  }
}

export async function approveInvoiceCorrectionAction(originalId: string, draftId: string, reason: string, confirmed: boolean) {
  const user = await requireAuth();
  try {
    const { id } = await InvoiceCorrectionService.approve({ originalId, draftId }, user.id, reason.slice(0, 2000), confirmed);
    return { success: true as const, id };
  } catch (error) {
    return failure(error);
  }
}

export async function issueInvoiceCorrectionAction(approvalId: string) {
  await requireAuth();
  try {
    const record = await InvoiceCorrectionService.issue(approvalId);
    revalidatePath("/invoices");
    revalidatePath("/invoice-compliance");
    revalidatePath("/reports");
    return { success: true as const, replacementId: record.replacementId };
  } catch (error) {
    return failure(error);
  }
}
