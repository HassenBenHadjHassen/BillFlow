import { createHash } from "node:crypto";
import type { Client, CompanySettings, InvoiceIssuer, Prisma } from "@prisma/client";
import { z } from "zod";
import db from "@/lib/db";
import { isFrench, isIndividualIssuer, normalizeBillingPhone, registrationDigits, validSiren, validSiret, vatId } from "@/lib/invoice-compliance";
import { IssuerSchema } from "@/schemas";
import { invoiceTransaction } from "./invoice-record";
import { auditConfiguration, type ConfigurationActor } from "./configuration-audit.service";

export const IssuerMigrationInput = z.object({
  legacySettingsId: z.number().int().positive(),
  issuer: IssuerSchema,
  client: z.object({ id: z.string().min(1), siren: z.string().refine(validSiren, "Enter the verified client SIREN.") }).optional(),
  normalizeClients: z.boolean().default(false),
});

type MigrationInput = z.infer<typeof IssuerMigrationInput>;
type ClientChanges = { siren?: string; phone?: string; customerType?: "Business" };
type IssuerChanges = Omit<Prisma.InvoiceIssuerCreateInput, "contracts" | "invoices" | "defaultFor">;

function comparable(value?: string | null) {
  return value?.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\bbd\.?\s+/g, "boulevard ")
    .replace(/[^a-z0-9]/g, "") ?? "";
}

function legacyMatch(legacy: CompanySettings, input: MigrationInput["issuer"]) {
  if (!isFrench(legacy.country) || /\b(?:ltd|limited)\b/i.test(legacy.companyName) || comparable(legacy.companyName).includes("trinibuy")) return false;
  const savedSiret = registrationDigits(legacy.siret);
  if (savedSiret) return savedSiret === registrationDigits(input.siret);
  const name = comparable(legacy.companyName);
  const validName = name && [input.legalName, input.companyName, input.legalName + " EI"].some((value) => comparable(value) === name);
  return Boolean(validName && input.address && input.city && input.postalCode &&
    comparable(legacy.address) === comparable(input.address) && comparable(legacy.city) === comparable(input.city) &&
    comparable(legacy.postalCode) === comparable(input.postalCode));
}

function inspectBillingClient(client: Client, includeDerived: boolean, selected?: MigrationInput["client"]) {
  const changes: ClientChanges = {};
  const findings: string[] = [];
  const siret = registrationDigits(client.siret);
  const siren = registrationDigits(client.siren);
  const vat = vatId(client.vatNumber);
  const derivedSiren = isFrench(client.country) && validSiret(siret) ? siret.slice(0, 9) : null;
  const inconsistent = (siren && !validSiren(siren)) || (derivedSiren && siren && derivedSiren !== siren) ||
    (derivedSiren && vat && (!/^FR[A-Z0-9]{2}\d{9}$/.test(vat) || !vat.endsWith(derivedSiren)));
  if (isFrench(client.country) && !derivedSiren) findings.push("Verify the French establishment registration.");
  if (!isFrench(client.country) && client.customerType !== "Consumer" && !siret && !siren && !vat) {
    findings.push("Verify the local business registration or VAT identifier.");
  }
  if (inconsistent) findings.push("Reconcile the French registration and VAT identifiers.");
  if (!client.customerType) findings.push("Confirm whether this customer is a business, consumer, or public body.");
  if (client.purchaseOrderRequired == null) findings.push("Purchase order applicability has not been confirmed at client level.");
  if (includeDerived && derivedSiren && !siren && !inconsistent) changes.siren = derivedSiren;
  const phone = normalizeBillingPhone(client.phone, client.country);
  if (client.phone && !phone) findings.push("Confirm the phone number before normalizing it.");
  else if (includeDerived && phone && phone !== client.phone) changes.phone = phone;
  if (selected) {
    if (!derivedSiren || derivedSiren !== registrationDigits(selected.siren) || inconsistent ||
        (client.customerType && client.customerType !== "Business")) {
      findings.push("The selected business does not match the verified SIREN or the existing customer type.");
    } else {
      if (!client.customerType) changes.customerType = "Business";
      if (!siren) changes.siren = derivedSiren;
      if (phone && phone !== client.phone) changes.phone = phone;
    }
  }
  return { id: client.id, name: client.companyName, findings, changes };
}

async function buildPlan(tx: Prisma.TransactionClient, input: MigrationInput) {
  const { issuer: requested } = input;
  const siren = registrationDigits(requested.siren);
  const siret = registrationDigits(requested.siret);
  if (!isFrench(requested.country) || !isIndividualIssuer(requested.legalForm) || !validSiren(siren) ||
      !validSiret(siret) || !siret.startsWith(siren) || !requested.address || !requested.city || !requested.postalCode ||
      !requested.defaultVatTreatment || !requested.defaultCurrency) {
    throw new Error("Provide the complete, verified French EI identity, VAT regime and currency.");
  }
  const [legacy, settings, profiles, clients] = await Promise.all([
    tx.companySettings.findUnique({ where: { id: input.legacySettingsId } }),
    tx.companySettings.findFirst({ orderBy: { id: "asc" }, select: { id: true, defaultIssuerId: true } }),
    tx.invoiceIssuer.findMany(),
    tx.client.findMany({ where: { isArchived: false }, orderBy: [{ companyName: "asc" }, { id: "asc" }] }),
  ]);
  const matches = profiles.filter((profile) => registrationDigits(profile.siren) === siren || registrationDigits(profile.siret) === siret);
  const existing = matches[0] ?? null;
  const blockers: string[] = [];
  if (!legacy || !legacyMatch(legacy, requested)) blockers.push("The legacy settings could not be tied to this French EI. Confirm the original registration and contact and bank ownership in Settings before copying them.");
  if (matches.length > 1 || (existing && (!isFrench(existing.country) || !isIndividualIssuer(existing.legalForm) ||
    comparable(existing.legalName) !== comparable(requested.legalName) || (existing.siret && registrationDigits(existing.siret) !== siret)))) {
    blockers.push("An existing issuer has a conflicting legal identity or establishment. Review the existing profiles before importing.");
  }
  if (profiles.some(({ id, sequencePrefix }) => id !== existing?.id && sequencePrefix === requested.sequencePrefix)) {
    blockers.push("The numbering prefix belongs to a different issuer. Select a distinct prefix.");
  }
  if (settings?.defaultIssuerId && settings.defaultIssuerId !== existing?.id) {
    blockers.push("A different default issuer is configured. Review or clear it in Settings before this import.");
  }
  const selected = clients.find((client) => client.id === input.client?.id);
  if (input.client && !selected) blockers.push("The selected billing client does not exist or is archived.");
  const audit = clients.map((client) => inspectBillingClient(client, input.normalizeClients, client.id === selected?.id ? input.client : undefined));
  if (input.client && audit.find((entry) => entry.id === selected?.id)?.findings.some((message) => message.startsWith("The selected business"))) {
    blockers.push("The selected client identity or customer type requires review.");
  }

  const identity: IssuerChanges = {
    legalName: requested.legalName, legalForm: "EI", companyName: requested.companyName || requested.legalName,
    country: "France", address: requested.address, postalCode: requested.postalCode, city: requested.city, siren, siret,
    defaultVatTreatment: requested.defaultVatTreatment, defaultCurrency: requested.defaultCurrency,
    businessSize: requested.businessSize, paymentMethod: requested.paymentMethod, earlyDiscount: requested.earlyDiscount,
    sequencePrefix: requested.sequencePrefix,
  };
  const contact = legacy && legacyMatch(legacy, requested) ? {
    email: legacy.email?.trim() || null, phone: normalizeBillingPhone(legacy.phone, legacy.country),
    bankName: legacy.bankName?.trim() || null, iban: legacy.iban?.trim() || null, bic: legacy.bic?.trim() || null,
    logo: legacy.logo,
  } : null;
  const source = { ...identity, ...contact };
  // Fill missing fields only. An approved profile or series is never reset by an import.
  const changes = existing ? Object.fromEntries(Object.entries(source).filter(([field, value]) => {
    const saved = existing[field as keyof InvoiceIssuer];
    return field !== "sequencePrefix" && value != null && value !== "" && (saved == null || saved === "");
  })) as Prisma.InvoiceIssuerUpdateInput : {};
  const details = {
    legalName: identity.legalName, legalForm: identity.legalForm, siren, siret, address: identity.address,
    postalCode: identity.postalCode, city: identity.city, vat: existing?.defaultVatTreatment ?? identity.defaultVatTreatment,
    currency: existing?.defaultCurrency ?? identity.defaultCurrency, sequencePrefix: existing?.sequencePrefix ?? identity.sequencePrefix,
    emailAvailable: Boolean(existing?.email || contact?.email), phoneAvailable: Boolean(existing?.phone || contact?.phone),
    bankAvailable: Boolean(existing?.bankName || contact?.bankName),
    ibanEnding: (existing?.iban || contact?.iban)?.replace(/\s/g, "").slice(-4) ?? null,
    bicAvailable: Boolean(existing?.bic || contact?.bic),
  };
  const fingerprint = createHash("sha256").update(JSON.stringify({ legacy, settings, existing, source, audit, blockers })).digest("hex");
  return { legacy, settings, existing, source, changes, audit, blockers, fingerprint, details };
}

export async function previewIssuerMigration(values: unknown) {
  const input = IssuerMigrationInput.parse(values);
  const { audit, blockers, fingerprint, details, existing } = await db.$transaction((tx) => buildPlan(tx, input));
  return { audit, blockers, fingerprint, details, existingIssuerId: existing?.id ?? null };
}

export async function applyIssuerMigration(values: unknown, fingerprint: string, confirmed: boolean, actor?: ConfigurationActor) {
  if (!confirmed) throw new Error("Confirm the backup, issuer identity and proposed client changes before importing.");
  const input = IssuerMigrationInput.parse(values);
  return invoiceTransaction(async ({ tx }) => {
    const plan = await buildPlan(tx, input);
    if (fingerprint !== plan.fingerprint) throw new Error("The configuration changed after preview. Review a new preview.");
    if (plan.blockers.length || !plan.settings) throw new Error(plan.blockers.join(" ") || "Create the business settings before importing.");
    const issuer = plan.existing
      ? Object.keys(plan.changes).length ? await tx.invoiceIssuer.update({ where: { id: plan.existing.id }, data: plan.changes }) : plan.existing
      : await tx.invoiceIssuer.create({ data: plan.source });
    if (plan.settings.defaultIssuerId !== issuer.id) {
      await tx.companySettings.update({ where: { id: plan.settings.id }, data: { defaultIssuerId: issuer.id } });
      if (actor) await auditConfiguration(tx, actor, "set_french_default", String(plan.settings.id),
        { defaultIssuerId: plan.settings.defaultIssuerId }, { defaultIssuerId: issuer.id });
    }
    if (actor) await auditConfiguration(tx, actor, "import_legacy_issuer", issuer.id, plan.existing ?? {},
      plan.existing ? plan.changes : plan.source);
    for (const client of plan.audit) {
      if (Object.keys(client.changes).length) {
        await tx.client.update({ where: { id: client.id }, data: client.changes });
        if (actor) await auditConfiguration(tx, actor, "update_client_from_legacy", client.id, {}, client.changes);
      }
    }
    return { issuerId: issuer.id, updatedClients: plan.audit.filter(({ changes }) => Object.keys(changes).length).length };
  });
}

export async function billingClientReadiness() {
  const clients = await db.client.findMany({ where: { isArchived: false }, orderBy: { companyName: "asc" } });
  return clients.map((client) => inspectBillingClient(client, true))
    .filter(({ findings, changes }) => findings.length || Object.keys(changes).length);
}
