import { createHmac, timingSafeEqual } from "node:crypto";
import type { InvoiceIssuer, Prisma } from "@prisma/client";
import { z } from "zod";
import db from "@/lib/db";
import { dateKey, frenchDate, frenchPenaltyPeriod, isFrench, normalizeBillingPhone, registrationDigits, validSiren, validSiret, verifiedPenaltyPeriods } from "@/lib/invoice-compliance";
import { readRecurringTerms } from "@/lib/contract-billing";
import { ClientSchema, ContractInvoiceTermsFields, IssuerFields, IssuerSchema, NumberingCutoverFields, PenaltyPeriodSchema } from "@/schemas";
import { ClientService } from "./client.service";
import { ContractService } from "./contract.service";
import { billingClientReadiness } from "./issuer-configuration.service";
import { auditConfiguration, changedConfigurationFields as changedFields, describeConfigurationChanges,
  type ConfigurationActor as Actor, type ConfigurationFields as Fields } from "./configuration-audit.service";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,120}$/);
const evidence = z.string().trim().min(15).max(2000);
const setAsFrenchDefault = z.boolean().optional().describe("True sets the French default. False clears this profile if it is currently the default. Omit to keep the current setting.");
const issuerPatch = IssuerFields.partial().strict();
const clientPatch = ClientSchema.partial().strict();
const ratePatch = PenaltyPeriodSchema.omit({ startsOn: true }).partial().strict();

export const configInputs = {
  create_invoice_issuer: z.object({ profile: IssuerFields.strict(), setAsFrenchDefault, evidence }),
  update_invoice_issuer: z.object({ issuerId: id, changes: issuerPatch, setAsFrenchDefault, evidence }),
  update_client: z.object({ clientId: id, changes: clientPatch, evidence }),
  update_contract_invoice_terms: z.object({ contractId: id, changes: ContractInvoiceTermsFields, evidence }),
  create_payment_rate_period: z.object({ period: PenaltyPeriodSchema.strict(), evidence }),
  update_payment_rate_period: z.object({ startsOn: PenaltyPeriodSchema.shape.startsOn, changes: ratePatch, evidence }),
  approve_numbering_cutover: NumberingCutoverFields.extend({ issuerId: id }),
};

export const ConfigurationProposal = z.discriminatedUnion("action", [
  configInputs.create_invoice_issuer.extend({ action: z.literal("create_invoice_issuer") }).strict(),
  configInputs.update_invoice_issuer.extend({ action: z.literal("update_invoice_issuer") }).strict(),
  configInputs.update_client.extend({ action: z.literal("update_client") }).strict(),
  configInputs.update_contract_invoice_terms.extend({ action: z.literal("update_contract_invoice_terms") }).strict(),
  configInputs.create_payment_rate_period.extend({ action: z.literal("create_payment_rate_period") }).strict(),
  configInputs.update_payment_rate_period.extend({ action: z.literal("update_payment_rate_period") }).strict(),
  configInputs.approve_numbering_cutover.extend({ action: z.literal("approve_numbering_cutover") }).strict(),
]);

type Proposal = z.infer<typeof ConfigurationProposal>;
type Plan = { before: Fields; after: Fields; state?: unknown; apply: () => Promise<string> };
type IssuerInput = z.input<typeof IssuerFields>;
const issuerFieldNames = Object.keys(IssuerFields.shape) as (keyof IssuerInput)[];
const recordId = (value: string, prefix: string) => value.startsWith(prefix + ":") ? value.slice(prefix.length + 1) : value;

export class ConfigurationError extends Error {}

export function issuerDetails(issuer: InvoiceIssuer, defaultIssuerId?: string | null, includeBanking = false) {
  const { bankName, iban, bic, logo: _logo, ...profile } = issuer;
  return { ...profile, isDefault: issuer.id === defaultIssuerId, banking: includeBanking ? { bankName, iban, bic } : {
    bankNameRecorded: Boolean(bankName), ibanEnding: iban?.replace(/\s/g, "").slice(-4) ?? null, bicRecorded: Boolean(bic),
  } };
}

export async function listPaymentRatePeriods(tx: Pick<Prisma.TransactionClient, "invoicePenaltyPeriod"> = db) {
  const saved = await tx.invoicePenaltyPeriod.findMany({ orderBy: { startsOn: "desc" } });
  return [...saved.map((period) => ({ ...period, startsOn: dateKey(period.startsOn), source: "configured" })),
    ...verifiedPenaltyPeriods.filter((period) => !saved.some((row) => dateKey(row.startsOn) === dateKey(period.startsOn)))
      .map((period) => ({ ...period, startsOn: dateKey(period.startsOn), source: "built-in" }))]
    .sort((a, b) => b.startsOn.localeCompare(a.startsOn));
}

function requireFrenchRegistration(issuer: Pick<InvoiceIssuer, "country" | "siren" | "siret">) {
  if (!isFrench(issuer.country) || !validSiren(issuer.siren) || !validSiret(issuer.siret) ||
    !registrationDigits(issuer.siret).startsWith(registrationDigits(issuer.siren))) {
    throw new ConfigurationError("Choose a verified French issuer with a matching SIREN and SIRET.");
  }
}

export async function setFrenchDefault(tx: Prisma.TransactionClient, issuerId: string | null, actor?: Actor) {
  const settings = await tx.companySettings.findFirst({ orderBy: { id: "asc" }, select: { id: true, defaultIssuerId: true } });
  if (!settings) throw new ConfigurationError("Set up the business profile before choosing a French default.");
  if (issuerId) requireFrenchRegistration(await tx.invoiceIssuer.findUniqueOrThrow({ where: { id: issuerId } }));
  if (settings.defaultIssuerId !== issuerId) {
    await tx.companySettings.update({ where: { id: settings.id }, data: { defaultIssuerId: issuerId } });
    if (actor) await auditConfiguration(tx, actor, "set_french_default", String(settings.id),
      { defaultIssuerId: settings.defaultIssuerId }, { defaultIssuerId: issuerId });
  }
}

async function issuerPlan(tx: Prisma.TransactionClient, actor: Actor, issuerId: string | undefined, changes: Partial<IssuerInput>, makeDefault?: boolean): Promise<Plan> {
  const current = issuerId ? await tx.invoiceIssuer.findUnique({ where: { id: issuerId } }) : null;
  if (issuerId && !current) throw new ConfigurationError("Choose a configured legal issuer.");
  const before = current ? Object.fromEntries(issuerFieldNames.map((field) => [field, current[field]])) : {};
  const candidate = IssuerSchema.parse({ ...before, ...changes });
  const { siren, siret, companyName, ...details } = candidate;
  const normalized = { ...details, companyName: companyName || candidate.legalName,
    siren: registrationDigits(siren) || null, siret: registrationDigits(siret) || null };
  const patch = current ? Object.fromEntries(Object.keys(changes).map((field) => [field, normalized[field as keyof typeof normalized]])) : normalized;
  if (current && ((current.siren && normalized.siren !== current.siren) ||
    normalized.country !== current.country || (current.cutoverApprovedAt && normalized.sequencePrefix !== current.sequencePrefix))) {
    throw new ConfigurationError("Keep the issuer’s registration, country and approved series. Create a separate issuer for another business.");
  }
  const duplicate = await tx.invoiceIssuer.findFirst({ where: { ...(issuerId && { id: { not: issuerId } }),
    OR: [{ sequencePrefix: normalized.sequencePrefix }, ...(normalized.siren ? [{ siren: normalized.siren }] : [])] }, select: { id: true } });
  if (duplicate) throw new ConfigurationError("An issuer already uses this registration or numbering prefix.");
  const settings = makeDefault !== undefined ? await tx.companySettings.findFirst({ orderBy: { id: "asc" }, select: { id: true, defaultIssuerId: true } }) : null;
  const changesDefault = makeDefault === true || (makeDefault === false && issuerId != null && settings?.defaultIssuerId === issuerId);
  if (makeDefault) {
    requireFrenchRegistration(normalized);
    if (!settings) throw new ConfigurationError("Set up the business profile before choosing a French default.");
  }
  return { before: { ...before, ...(settings && { frenchDefaultIssuer: settings.defaultIssuerId }) },
    after: { ...patch, ...(changesDefault && { frenchDefaultIssuer: makeDefault ? issuerId ?? "New issuer" : null }) }, state: current,
    apply: async () => {
      const saved = current ? await tx.invoiceIssuer.update({ where: { id: current.id }, data: patch })
        : await tx.invoiceIssuer.create({ data: normalized });
      if (changesDefault) await setFrenchDefault(tx, makeDefault ? saved.id : null, actor);
      return saved.id;
    } };
}

async function cutoverPlan(tx: Prisma.TransactionClient, actor: Actor, issuerId: string, values: z.infer<typeof NumberingCutoverFields>): Promise<Plan> {
  const issuer = await tx.invoiceIssuer.findUnique({ where: { id: issuerId } });
  if (!issuer) throw new ConfigurationError("Choose a configured legal issuer.");
  requireFrenchRegistration(issuer);
  if (issuer.cutoverApprovedAt) throw new ConfigurationError("This issuer’s numbering cutover has already been approved.");
  const lastDate = values.lastIssueDate && dateKey(values.lastIssueDate);
  if ((lastDate && lastDate > frenchDate()) || (values.lastNumber > 0 && !lastDate) ||
    (issuer.lastIssueDate && (!lastDate || lastDate < dateKey(issuer.lastIssueDate)))) {
    throw new ConfigurationError("Enter the last verified issue date for the selected sequence.");
  }
  const prefix = issuer.sequencePrefix + "-";
  const reserved = await tx.invoice.findMany({ where: { status: { not: "Draft" }, invoiceNumber: { startsWith: prefix } },
    orderBy: { invoiceNumber: "asc" }, select: { invoiceNumber: true, issueDate: true } });
  let minimum = issuer.sequenceNumber;
  for (const invoice of reserved) {
    const suffix = invoice.invoiceNumber.slice(prefix.length);
    if (!/^\d+$/.test(suffix) || !Number.isSafeInteger(Number(suffix))) {
      throw new ConfigurationError("Review the historical numbers using this prefix or choose a separate series before cutover.");
    }
    minimum = Math.max(minimum, Number(suffix));
    if (!lastDate || dateKey(invoice.issueDate) > lastDate) throw new ConfigurationError("The register contains a later invoice using this prefix.");
  }
  if (values.lastNumber < minimum) throw new ConfigurationError(`Enter a last number of at least ${minimum}; the register already reserves that number.`);
  const nextNumber = prefix + String(values.lastNumber + 1).padStart(6, "0");
  if (await tx.invoice.findUnique({ where: { invoiceNumber: nextNumber }, select: { id: true } })) {
    throw new ConfigurationError("The next legal invoice number is already in use. Review the invoice register before cutover.");
  }
  const before = { sequenceNumber: issuer.sequenceNumber, lastIssueDate: issuer.lastIssueDate && dateKey(issuer.lastIssueDate), approved: false };
  const after = { sequenceNumber: values.lastNumber, lastIssueDate: lastDate, approved: true };
  return { before, after, state: { issuer, reserved }, apply: async () => {
    const { count } = await tx.invoiceIssuer.updateMany({ where: { id: issuerId, cutoverApprovedAt: null }, data: {
      sequenceNumber: values.lastNumber, lastIssueDate: lastDate ? new Date(lastDate) : null,
      cutoverApprovedAt: new Date(), cutoverReason: `${actor.id} · ${values.reason}`,
    } });
    if (!count) throw new ConfigurationError("This issuer’s numbering cutover has already been approved.");
    return issuerId;
  } };
}

async function createPlan(tx: Prisma.TransactionClient, proposal: Proposal, actor: Actor): Promise<Plan> {
  switch (proposal.action) {
    case "create_invoice_issuer": return issuerPlan(tx, actor, undefined, proposal.profile, proposal.setAsFrenchDefault);
    case "update_invoice_issuer": return issuerPlan(tx, actor, recordId(proposal.issuerId, "issuer"), proposal.changes, proposal.setAsFrenchDefault);
    case "approve_numbering_cutover": return cutoverPlan(tx, actor, recordId(proposal.issuerId, "issuer"), proposal);
    case "update_client": {
      const id = recordId(proposal.clientId, "client");
      const client = await tx.client.findFirst({ where: { id, isArchived: false } });
      if (!client) throw new ConfigurationError("Choose an active client.");
      const changes = { ...proposal.changes };
      const country = changes.country ?? client.country;
      if (changes.phone != null) changes.phone = normalizeBillingPhone(changes.phone, country) ?? changes.phone;
      if (isFrench(country) && ["country", "siren", "siret"].some((field) => field in changes)) {
        const merged = { ...client, ...changes };
        if ((merged.siren && !validSiren(merged.siren)) || (merged.siret && !validSiret(merged.siret)) ||
          (merged.siren && merged.siret && !registrationDigits(merged.siret).startsWith(registrationDigits(merged.siren)))) {
          throw new ConfigurationError("Verify the client’s French SIREN and matching SIRET.");
        }
      }
      return { before: client, after: changes, apply: async () => (await ClientService.updateClient(id, changes, tx)).id };
    }
    case "update_contract_invoice_terms": {
      const id = recordId(proposal.contractId, "contract");
      const contract = await tx.contract.findFirst({ where: { id, isArchived: false } });
      if (!contract) throw new ConfigurationError("Choose an active contract.");
      const changes = { ...proposal.changes };
      if (changes.issuerId) {
        changes.issuerId = recordId(changes.issuerId, "issuer");
        if (!await tx.invoiceIssuer.findUnique({ where: { id: changes.issuerId }, select: { id: true } })) {
          throw new ConfigurationError("Choose a configured legal issuer for this contract.");
        }
        if (!contract.issuerId && !contract.latePenaltyBasis && !changes.latePenaltyBasis) {
          throw new ConfigurationError("Select the verified late-payment basis or RequiresReview when assigning this contract’s first issuer.");
        }
      }
      return { before: contract, after: changes, apply: async () => (await ContractService.updateContract(id, changes,
        { reviewerId: actor.id, confirmed: true, evidence: proposal.evidence }, tx)).id };
    }
    case "create_payment_rate_period":
    case "update_payment_rate_period": {
      const startsOn = proposal.action === "create_payment_rate_period" ? proposal.period.startsOn : proposal.startsOn;
      const date = new Date(startsOn);
      const saved = await tx.invoicePenaltyPeriod.findUnique({ where: { startsOn: date } });
      if (proposal.action === "create_payment_rate_period" && saved) throw new ConfigurationError("A configured rate period already exists. Use update_payment_rate_period.");
      const effective = saved ?? verifiedPenaltyPeriods.find((period) => dateKey(period.startsOn) === startsOn);
      if (proposal.action === "update_payment_rate_period" && !effective) throw new ConfigurationError("Choose an existing rate period or use create_payment_rate_period.");
      const period = PenaltyPeriodSchema.parse(proposal.action === "create_payment_rate_period" ? proposal.period : { ...effective, ...proposal.changes, startsOn });
      const { startsOn: _startsOn, ...rates } = period;
      return { before: effective ? { ...effective, startsOn, source: saved ? "configured" : "built-in" } : {}, after: { ...period, source: "configured" },
        state: { saved: Boolean(saved) }, apply: async () => {
          await tx.invoicePenaltyPeriod.upsert({ where: { startsOn: date }, create: { startsOn: date, ...rates }, update: rates });
          return startsOn;
        } };
    }
  }
}

const previewLifetime = 15 * 60 * 1000;

function receipt(proposal: Proposal, actor: Actor, plan: Plan, expires: number) {
  const secret = process.env.BETTER_AUTH_SECRET || process.env.AUTH_SECRET;
  if (!secret) throw new ConfigurationError("Configuration approval is unavailable. Check the BillFlow server secret.");
  return createHmac("sha256", secret).update(JSON.stringify([actor.id, proposal, plan.before, plan.after, plan.state, expires])).digest("hex");
}

export async function previewConfiguration(proposal: Proposal, actor: Actor) {
  return db.$transaction(async (tx) => {
    const plan = await createPlan(tx, proposal, actor);
    const changes = describeConfigurationChanges(plan.before, plan.after, true);
    if (!changes.length) throw new ConfigurationError("Provide at least one configuration change.");
    const expires = Date.now() + previewLifetime;
    return { action: proposal.action, changes, expiresAt: new Date(expires).toISOString(), previewToken: `${expires}.${receipt(proposal, actor, plan, expires)}`,
      ...(proposal.action === "approve_numbering_cutover" && { series: (plan.state as { issuer: InvoiceIssuer }).issuer.sequencePrefix }) };
  });
}

export async function applyConfiguration(tx: Prisma.TransactionClient, proposal: Proposal, actor: Actor, previewToken?: string) {
  const plan = await createPlan(tx, proposal, actor);
  if (actor.source === "mcp") {
    const [expiresText, signature] = (previewToken ?? "").split(".");
    const expires = Number(expiresText);
    if (!Number.isSafeInteger(expires) || expires <= Date.now() || !signature || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(receipt(proposal, actor, plan, expires)))) {
      throw new ConfigurationError("The preview expired or the configuration changed. Review a new preview before applying.");
    }
  }
  const changed = changedFields(plan.before, plan.after);
  if (!changed.length && actor.source === "mcp") throw new ConfigurationError("Provide at least one configuration change.");
  const id = await plan.apply();
  await auditConfiguration(tx, actor, proposal.action, id, plan.before, plan.after);
  return { id, changed };
}

export async function readiness() {
  const [settings, issuers, clients, contracts, ratePeriods] = await Promise.all([
    db.companySettings.findFirst({ orderBy: { id: "asc" }, select: { defaultIssuerId: true } }),
    db.invoiceIssuer.findMany({ orderBy: { legalName: "asc" } }),
    billingClientReadiness(),
    db.contract.findMany({ where: { isArchived: false, status: "Active" }, select: {
      id: true, title: true, contractNumber: true, issuerId: true, latePenaltyBasis: true, purchaseOrderRequired: true,
      purchaseOrder: true, recurringInvoiceTerms: true, client: { select: { purchaseOrderRequired: true, customerType: true } },
    } }), listPaymentRatePeriods(),
  ]);
  const contractFindings = contracts.flatMap(({ client, ...contract }) => {
    const terms = readRecurringTerms(contract.recurringInvoiceTerms);
    const findings = [!contract.issuerId && "Verify the contract issuer against the signed agreement.",
      ["RequiresReview", "LegalInterest"].includes(contract.latePenaltyBasis ?? "") && "Review the contract late-payment clause.",
      (contract.purchaseOrderRequired ?? client.purchaseOrderRequired) == null && !contract.purchaseOrder && "Confirm purchase order applicability.",
      contract.purchaseOrderRequired === true && !contract.purchaseOrder && "Record the required purchase order reference.",
      contract.recurringInvoiceTerms != null && !terms && "Review the recurring invoice schedule.",
      terms?.billingMode === "RecurringAdvance" && client.customerType !== "Business" && "Review the business client classification for recurring advance invoicing."].filter(Boolean);
    return findings.length ? [{ id: contract.id, contractNumber: contract.contractNumber, findings }] : [];
  });
  return { defaultIssuerId: settings?.defaultIssuerId ?? null,
    issuers: issuers.map((issuer) => ({ id: issuer.id, legalName: issuer.legalName, cutoverApproved: Boolean(issuer.cutoverApprovedAt),
      missing: ["address", "city", "postalCode", "email", "phone", "iban", "bic", "bankName", "defaultVatTreatment", "defaultCurrency", "paymentMethod", "earlyDiscount"]
        .filter((field) => !issuer[field as keyof InvoiceIssuer]),
      registrationNeedsReview: isFrench(issuer.country) && (!validSiren(issuer.siren) || !validSiret(issuer.siret) ||
        !registrationDigits(issuer.siret).startsWith(registrationDigits(issuer.siren))) })),
    clients: clients.slice(0, 50).map(({ id, name, findings, changes }) => ({ id, name, findings, repairableFields: Object.keys(changes) })), clientReviewCount: clients.length,
    contracts: contractFindings.slice(0, 50), contractReviewCount: contractFindings.length,
    recurringContracts: contracts.flatMap(({ id, contractNumber, recurringInvoiceTerms }) => {
      const terms = readRecurringTerms(recurringInvoiceTerms);
      return terms ? [{ id, contractNumber, frequency: terms.frequency, billingMode: terms.billingMode,
        installmentCount: terms.installments.length, allowsPaymentRequests: terms.allowPaymentRequests }] : [];
    }).slice(0, 50),
    currentRatePeriod: frenchPenaltyPeriod(frenchDate(), ratePeriods) ?? null };
}
