import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import db from "@/lib/db";
import { applicationSettings, applyConfiguration, applyConfigurationBatch, configInputs, ConfigurationBatch, ConfigurationError,
  ConfigurationProposal, issuerDetails, listPaymentRatePeriods, previewConfiguration, previewConfigurationBatch, readiness,
  resettableSettings } from "@/services/invoice-configuration.service";
import { chooseIssuerId, effectiveBilling } from "@/lib/billing-preferences";
import { resolveInvoiceContext } from "@/services/invoice-record";
import { MCP_WRITE_SCOPE } from "./http-config";
import { runMutation } from "./mutations";

export type WriteTool = <S extends z.ZodRawShape>(name: string, description: string, schema: z.ZodObject<S>,
  run: (input: z.output<z.ZodObject<S>>, auth: AuthInfo) => Promise<Record<string, unknown>>) => void;

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,120}$/);
const bareId = (value: string, prefix: string) => value.startsWith(prefix + ":") ? value.slice(prefix.length + 1) : value;

function owner(auth?: AuthInfo) {
  const ownerId = auth?.extra?.ownerId;
  if (typeof ownerId !== "string" || !ownerId) throw new ConfigurationError("A BillFlow owner connection is required.");
  return { id: ownerId, source: "mcp" as const };
}

function previewOwner(auth?: AuthInfo) {
  if (!auth?.scopes.includes(MCP_WRITE_SCOPE)) throw new ConfigurationError("Connect BillFlow with write permission to preview a configuration change.");
  return owner(auth);
}

async function report(read: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const data = await read();
    return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
  } catch (error) {
    const message = error instanceof ConfigurationError ? error.message
      : error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join(" ") : "BillFlow could not read this configuration.";
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

export function registerConfigurationReads(server: McpServer, base: URL, scopes: string[]) {
  const meta = { securitySchemes: [{ type: "oauth2", scopes }] };
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const url = (path: string) => new URL(path, base).href;

  server.registerTool("get_application_settings", {
    description: "Read global invoice preferences and the default issuer. Request full legacy banking details only when specifically needed.",
    inputSchema: z.object({ includeBanking: z.boolean().default(false), includeLogo: z.boolean().default(false) }).strict(), annotations, _meta: meta,
  }, async ({ includeBanking, includeLogo }, context) => report(async () => {
    owner(context.authInfo);
    const saved = await applicationSettings();
    const { iban, bic, bankName, logo, ...settings } = { iban: null, bic: null, bankName: null, logo: null, ...saved };
    return { settings: { ...settings, logoRecorded: Boolean(logo), ...(includeLogo && { logo }),
      banking: includeBanking ? { iban, bic, bankName } : {
        ibanEnding: iban?.replace(/\s/g, "").slice(-4) ?? null, bicRecorded: Boolean(bic), bankNameRecorded: Boolean(bankName),
      } }, url: url("/settings") };
  }));

  server.registerTool("get_configuration_schema", {
    description: "Discover configuration actions, field types, accepted values, validation, defaults, inheritance, dependencies, and approval requirements. Use tools/list for the complete operational action catalog.",
    inputSchema: z.object({ action: z.enum(Object.keys(configInputs) as [keyof typeof configInputs, ...(keyof typeof configInputs)[]]).optional() }).strict(),
    annotations, _meta: meta,
  }, async ({ action }) => report(async () => ({
    actions: action ? [action] : Object.keys(configInputs),
    schema: zodToJsonSchema(action ? configInputs[action].strict() : ConfigurationProposal, { $refStrategy: "none" }),
    resettableDefaults: { ...resettableSettings, billingPreferences: null },
    permissions: { read: scopes[0], mutations: MCP_WRITE_SCOPE, ownerConfirmation: true, requestIdRequired: true },
    inheritance: ["invoice", "contract", "client", "issuer", "application"],
    dependencies: {
      legal: "Mandatory invoice rules, known purchase orders and verified contract terms take precedence. Configure VAT treatment on an issuer, client or contract using verified facts.",
      issuer: "Use a reviewed issuer on linked contracts. French default requires matching French registration. Issuance requires an approved numbering cutover.",
      batch: "Review independent proposals together. A record created in one batch can be referenced by ID in a later batch.",
      delivery: "Invoice issuance and email delivery are separate approvals.",
    },
  })));

  server.registerTool("get_effective_configuration", {
    description: "Show invoice defaults and their source for a client and optional contract. Use the returned links to edit the source preferences.",
    inputSchema: z.object({ clientId: id, contractId: id.optional(), issuerId: id.optional() }).strict(), annotations, _meta: meta,
  }, async ({ clientId, contractId, issuerId }) => report(async () => db.$transaction(async (tx) => {
    const ids = { clientId: bareId(clientId, "client"), contractId: contractId && bareId(contractId, "contract"),
      issuerId: issuerId && bareId(issuerId, "issuer") };
    const parties = await resolveInvoiceContext(tx, ids).catch((error: unknown) => {
      throw new ConfigurationError(error instanceof Error ? error.message : "Choose an active client and contract.");
    });
    const { client, contract, issuer, application } = parties;
    return { values: effectiveBilling(parties),
      issuer: { ...chooseIssuerId(ids.issuerId, contract, client, application?.defaultIssuerId), name: issuer?.legalName ?? null },
      links: { client: url(`/clients/${client.id}#billing-preferences`), contract: contract && url(`/contracts/${contract.id}#invoice-terms`),
        issuer: url("/settings#legal-issuers"), application: url("/settings#invoice-preferences") } };
  })));

  server.registerTool("get_configuration_history", {
    description: "Read the owner's recent configuration audit entries. Optionally filter by a raw record ID.",
    inputSchema: z.object({ entityId: id.optional(), limit: z.number().int().min(1).max(100).default(25) }).strict(), annotations, _meta: meta,
  }, async ({ entityId, limit }, context) => report(async () => {
    owner(context.authInfo);
    const rows = await db.configurationAudit.findMany({ where: { entityId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit });
    return { history: rows.map((row) => ({ ...row, changes: JSON.parse(row.changes) })) };
  }));

  server.registerTool("preview_configuration_changes", {
    description: "Preview up to 15 independent changes for one owner approval. Submit the same proposals and token to apply_configuration_changes. A preview makes no permanent changes.",
    inputSchema: z.object({ proposals: ConfigurationBatch }).strict(), annotations, _meta: meta,
  }, async ({ proposals }, context) => report(async () => previewConfigurationBatch(proposals, previewOwner(context.authInfo))));

  server.registerTool("get_invoice_issuer", {
    description: "Read the issuer’s legal identity, VAT and payment defaults, numbering status, and masked banking details. Include full banking only when the owner asks for it.",
    inputSchema: z.object({ issuerId: id, includeBanking: z.boolean().default(false), includeLogo: z.boolean().default(false) }).strict(), annotations, _meta: meta,
  }, async ({ issuerId, includeBanking, includeLogo }, context) => report(async () => {
    owner(context.authInfo);
    const [issuer, settings] = await db.$transaction([
      db.invoiceIssuer.findUnique({ where: { id: bareId(issuerId, "issuer") } }),
      db.companySettings.findFirst({ orderBy: { id: "asc" }, select: { defaultIssuerId: true } }),
    ]);
    if (!issuer) throw new ConfigurationError("Choose a configured legal issuer with list_invoice_issuers.");
    return { issuer: { ...issuerDetails(issuer, settings?.defaultIssuerId, includeBanking), ...(includeLogo && { logo: issuer.logo }) },
      url: url("/settings#legal-issuers") };
  }));

  server.registerTool("get_client", {
    description: "Read the client’s billing profile, including registration, customer classification, and purchase order applicability.",
    inputSchema: z.object({ clientId: id }).strict(), annotations, _meta: meta,
  }, async ({ clientId }) => report(async () => {
    const client = await db.client.findUnique({ where: { id: bareId(clientId, "client") } });
    if (!client) throw new ConfigurationError("Choose an existing client with list_clients.");
    return { client, url: url(`/clients/${encodeURIComponent(client.id)}`) };
  }));

  server.registerTool("get_contract_invoice_terms", {
    description: "Read the contract’s issuer association, customer, VAT, payment deadline and method, purchase order and penalty terms.",
    inputSchema: z.object({ contractId: id }).strict(), annotations, _meta: meta,
  }, async ({ contractId }) => report(async () => {
    const contract = await db.contract.findUnique({ where: { id: bareId(contractId, "contract") }, select: {
      id: true, title: true, contractNumber: true, status: true, isArchived: true, clientId: true, issuerId: true, currency: true,
      vatTreatment: true, invoiceTaxRate: true, paymentTerms: true, paymentMethod: true, purchaseOrderRequired: true,
      purchaseOrder: true, earlyDiscount: true, latePenaltyBasis: true, latePenaltyRate: true, updatedAt: true, recurringInvoiceTerms: true,
      billingPreferences: true,
      client: { select: { companyName: true, customerType: true, purchaseOrderRequired: true } },
      issuer: { select: { legalName: true, defaultVatTreatment: true, paymentMethod: true, earlyDiscount: true, latePenaltyRate: true } },
    } });
    if (!contract) throw new ConfigurationError("Choose an existing contract with BillFlow search.");
    return { contract, url: url(`/contracts/${encodeURIComponent(contract.id)}#invoice-terms`) };
  }));

  server.registerTool("list_payment_rate_periods", {
    description: "List configured and built-in French late-payment rates by semester, including their official sources.",
    inputSchema: z.object({}).strict(), annotations, _meta: meta,
  }, async () => report(async () => ({ periods: await listPaymentRatePeriods() })));

  server.registerTool("preview_numbering_cutover", {
    description: "Preview the initial numbering cutover against the historical register. Obtain explicit owner approval for the proposed last number, date and reason before calling approve_numbering_cutover with this preview token.",
    inputSchema: configInputs.approve_numbering_cutover.strict(), annotations, _meta: meta,
  }, async (input, context) => report(async () => previewConfiguration(
    ConfigurationProposal.parse({ action: "approve_numbering_cutover", ...input }), previewOwner(context.authInfo))));

  server.registerTool("check_configuration_readiness", {
    description: "Read missing invoice configuration. To preview a proposed mutation, supply its action and exact fields in proposal. Present the returned changes to the owner and get explicit approval before applying them. Use preview_numbering_cutover for numbering.",
    inputSchema: z.object({ proposal: ConfigurationProposal.optional() }).strict(), annotations, _meta: meta,
  }, async ({ proposal }, context) => report(async () => proposal
    ? previewConfiguration(proposal, previewOwner(context.authInfo)) : readiness()));
}

export function registerConfigurationWrites(writeTool: WriteTool, requestId: z.ZodString, confirmed: z.ZodLiteral<true>) {
  const previewToken = z.string().regex(/^\d{13,16}\.[a-f0-9]{64}$/).describe("The fresh token from reviewing this exact action and values.");
  const approval = z.object({ requestId, confirmed, previewToken });

  writeTool("apply_configuration_changes", "Apply the exact reviewed batch atomically after explicit owner approval. Reuse the same request ID when retrying.",
    z.object({ proposals: ConfigurationBatch }).merge(approval), async ({ proposals, previewToken, requestId }, auth) => {
      const actor = owner(auth);
      return runMutation("apply_configuration_changes", requestId, { actorId: actor.id, proposals },
        ({ tx }) => applyConfigurationBatch(tx, proposals, actor, previewToken));
    });

  function write<S extends z.ZodRawShape>(action: keyof typeof configInputs, description: string, input: z.ZodObject<S>) {
    writeTool(action, description, input.merge(approval), async (values, auth) => {
      const { requestId, previewToken } = approval.parse(values);
      const actor = owner(auth);
      const proposal = ConfigurationProposal.parse({ action, ...input.strip().parse(values) });
      return runMutation(action, requestId, { actorId: actor.id, proposal },
        ({ tx }) => applyConfiguration(tx, proposal, actor, previewToken));
    });
  }

  write("create_invoice_issuer", "Create a separate verified legal issuer after preview and explicit approval. Use known registration and banking details.", configInputs.create_invoice_issuer);
  write("update_invoice_issuer", "Apply approved changes to an existing issuer for future drafts and issuance. Preview the exact patch first.", configInputs.update_invoice_issuer);
  write("update_client", "Apply an approved patch to a client’s billing profile. Omitted values remain as recorded.", configInputs.update_client);
  write("update_contract_invoice_terms", "Apply reviewed invoice terms to an existing contract. Quote or identify the signed agreement in evidence and obtain explicit approval.", configInputs.update_contract_invoice_terms);
  write("create_payment_rate_period", "Record a verified French semester payment rate from an official source after preview and approval.", configInputs.create_payment_rate_period);
  write("update_payment_rate_period", "Apply an approved correction to an existing French rate period for future invoice preparation.", configInputs.update_payment_rate_period);
  write("approve_numbering_cutover", "Approve the legal numbering starting point once after preview_numbering_cutover and explicit owner approval of the series, last number, date and reason.", configInputs.approve_numbering_cutover);
  write("update_application_settings", "Apply reviewed changes to application settings.", configInputs.update_application_settings);
  write("reset_configuration_defaults", "Reset selected preferences to the application defaults after owner approval. Legal identities and issued records are retained.", configInputs.reset_configuration_defaults);
  write("set_billing_preferences", "Apply reviewed invoice preferences at application, issuer, client or contract level. A null value clears the override.", configInputs.set_billing_preferences);
  write("archive_invoice_issuer", "Archive an inactive legal issuer after review. Historical invoices keep the original issuer.", configInputs.archive_invoice_issuer);
}
