"use server";

import { requireAuth } from "@/lib/auth";
import { ClientSchema } from "@/schemas";
import { ClientService } from "@/services/client.service";
import { auditConfiguration } from "@/services/configuration-audit.service";
import db from "@/lib/db";
import { revalidatePath } from "next/cache";

export async function createClientAction(formData: unknown) {
  const user = await requireAuth();
  const parse = ClientSchema.safeParse(formData);
  if (!parse.success) {
    return { success: false, error: parse.error.errors[0]?.message || "Validation failed" };
  }

  try {
    const client = await db.$transaction(async (tx) => {
      const saved = await ClientService.createClient(parse.data, tx);
      await auditConfiguration(tx, { id: user.id, source: "dashboard" }, "create_client", saved.id, {}, parse.data);
      return saved;
    });
    revalidatePath("/clients");
    revalidatePath("/dashboard");
    return { success: true, client };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}

export async function updateClientAction(id: string, formData: unknown) {
  const user = await requireAuth();
  const parse = ClientSchema.safeParse(formData);
  if (!parse.success) {
    return { success: false, error: parse.error.errors[0]?.message || "Validation failed" };
  }

  try {
    const client = await db.$transaction(async (tx) => {
      const before = await tx.client.findUniqueOrThrow({ where: { id } });
      const saved = await ClientService.updateClient(id, parse.data, tx);
      const changed = Object.fromEntries(Object.keys(parse.data).map((field) => [field, saved[field as keyof typeof saved]]));
      await auditConfiguration(tx, { id: user.id, source: "dashboard" }, "update_client", id, before, changed);
      return saved;
    });
    revalidatePath(`/clients/${id}`);
    revalidatePath("/clients");
    return { success: true, client };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}

export async function archiveClientAction(id: string) {
  await requireAuth();
  try {
    await ClientService.archiveClient(id);
    revalidatePath("/clients");
    revalidatePath("/dashboard");
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: (err as Error).message };
  }
}
