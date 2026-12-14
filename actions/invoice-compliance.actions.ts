"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAuth } from "@/lib/auth";
import db from "@/lib/db";
import { dateKey, frenchDate, isFrench, registrationDigits, validSiren, validSiret } from "@/lib/invoice-compliance";
import { InvoiceFields, IssuerSchema, PenaltyPeriodSchema, invoiceDate } from "@/schemas";
import { InvoiceCorrectionService } from "@/services/invoice-correction.service";
import { InvoiceService } from "@/services/invoice.service";
import { applyIssuerMigration, previewIssuerMigration } from "@/services/issuer-configuration.service";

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
  await requireAuth();
  try {
    const result = await applyIssuerMigration(values, fingerprint, confirmed);
    revalidatePath("/settings");
    revalidatePath("/clients", "layout");
    revalidatePath("/invoices", "layout");
    return { success: true as const, ...result };
  } catch (error) {
    return failure(error);
  }
}

export async function setDefaultIssuerAction(id: string | null) {
  await requireAuth();
  try {
    await db.$transaction(async (tx) => {
      const settings = await tx.companySettings.findFirst({ orderBy: { id: "asc" } });
      if (!settings) throw new Error("Set up the business profile first.");
      if (id) {
        const issuer = await tx.invoiceIssuer.findUniqueOrThrow({ where: { id } });
        if (!isFrench(issuer.country) || !validSiren(issuer.siren) || !validSiret(issuer.siret) ||
            !registrationDigits(issuer.siret).startsWith(registrationDigits(issuer.siren))) {
          throw new Error("Choose a verified French issuer with a SIREN and SIRET.");
        }
      }
      await tx.companySettings.update({ where: { id: settings.id }, data: { defaultIssuerId: id } });
    });
    revalidatePath("/settings");
    revalidatePath("/invoices/new");
    return { success: true as const };
  } catch (error) {
    return failure(error);
  }
}

export async function saveIssuerAction(id: string | null, values: unknown) {
  await requireAuth();
  try {
    const data = IssuerSchema.parse(values);
    const normalized = {
      ...data,
      companyName: data.companyName || data.legalName,
      siren: registrationDigits(data.siren) || null,
      siret: registrationDigits(data.siret) || null,
    };
    const result = await db.$transaction(async (tx) => {
      if (!id) return tx.invoiceIssuer.create({ data: normalized, select: { id: true } });
      const current = await tx.invoiceIssuer.findUniqueOrThrow({ where: { id } });
      if ((current.siren && normalized.siren !== current.siren) || current.country !== normalized.country ||
          (current.cutoverApprovedAt && current.sequencePrefix !== normalized.sequencePrefix)) {
        throw new Error("Keep the issuer's registration, country and approved sequence. Create a separate issuer for another business.");
      }
      return tx.invoiceIssuer.update({ where: { id }, data: normalized, select: { id: true } });
    });
    revalidatePath("/settings");
    revalidatePath("/invoices");
    return { success: true as const, id: result.id };
  } catch (error) {
    return failure(error);
  }
}

const cutoverSchema = z.object({
  lastNumber: z.number().int().min(0).max(2_000_000_000),
  lastIssueDate: invoiceDate.nullable(),
  reason: z.string().trim().min(15).max(2000),
  confirmed: z.literal(true),
});

export async function approveCutoverAction(id: string, values: unknown) {
  const user = await requireAuth();
  try {
    const input = cutoverSchema.parse(values);
    const lastDate = input.lastIssueDate && dateKey(input.lastIssueDate);
    if ((lastDate && lastDate > frenchDate()) || (input.lastNumber > 0 && !lastDate)) {
      throw new Error("Enter the last verified issue date for the selected sequence.");
    }
    await db.$transaction(async (tx) => {
      const issuer = await tx.invoiceIssuer.findUniqueOrThrow({ where: { id } });
      if (!issuer.siren || !isFrench(issuer.country)) throw new Error("Review the issuer profile before approving a French sequence.");
      const existing = await tx.invoice.findFirst({
        where: { invoiceNumber: { startsWith: issuer.sequencePrefix + "-" }, status: { not: "Draft" } },
        orderBy: { issueDate: "desc" },
      });
      if (existing && (!lastDate || dateKey(existing.issueDate) > lastDate)) throw new Error("The register contains a later invoice using this prefix.");
      const { count } = await tx.invoiceIssuer.updateMany({
        where: { id, cutoverApprovedAt: null },
        data: {
          sequenceNumber: input.lastNumber, lastIssueDate: lastDate ? new Date(lastDate) : null,
          cutoverApprovedAt: new Date(), cutoverReason: `${user.id} · ${input.reason}`,
        },
      });
      if (!count) throw new Error("This issuer's sequence has already been approved.");
    });
    revalidatePath("/settings");
    return { success: true as const };
  } catch (error) {
    return failure(error);
  }
}

export async function savePenaltyPeriodAction(values: unknown) {
  await requireAuth();
  try {
    const input = PenaltyPeriodSchema.parse(values);
    await db.invoicePenaltyPeriod.create({ data: { ...input, startsOn: new Date(input.startsOn) } });
    revalidatePath("/settings");
    return { success: true as const };
  } catch (error) {
    return failure(error);
  }
}

export async function editInvoiceDraftAction(id: string, values: unknown) {
  await requireAuth();
  try {
    const draft = await InvoiceService.updateDraft(id, InvoiceFields.partial().parse(values));
    revalidatePath(`/invoices/${id}`);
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
