import type { Prisma } from "@prisma/client";

export type ConfigurationActor = { id: string; source: "mcp" | "dashboard" };
export type ConfigurationFields = Record<string, unknown>;
const privateFields = new Set(["iban", "bic", "bankName", "email", "phone", "address", "billingAddress", "contactName", "notes", "logo", "billingPreferences"]);

export function changedConfigurationFields(before: ConfigurationFields, after: ConfigurationFields) {
  return Object.keys(after).filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
}

export function describeConfigurationChanges(before: ConfigurationFields, after: ConfigurationFields, showBankSuffix = false) {
  return changedConfigurationFields(before, after).map((field) => {
    const masked = (value: unknown) => !value ? null : field === "iban" && showBankSuffix
      ? `Ending in ${String(value).replace(/\s/g, "").slice(-4)}` : "Recorded";
    return { field, before: privateFields.has(field) ? masked(before[field]) : before[field] ?? null,
      after: privateFields.has(field) ? masked(after[field]) : after[field] ?? null };
  });
}

export async function auditConfiguration(tx: Prisma.TransactionClient, actor: ConfigurationActor, operation: string, entityId: string,
  before: ConfigurationFields, after: ConfigurationFields) {
  const changes = describeConfigurationChanges(before, after);
  if (changes.length) await tx.configurationAudit.create({ data: { actorId: actor.id, source: actor.source, operation, entityId, changes: JSON.stringify(changes) } });
}
