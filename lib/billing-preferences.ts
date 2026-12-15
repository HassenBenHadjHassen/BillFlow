import { z } from "zod";
import { INVOICE_PAYMENT_METHODS, isFrench, resolveVatTreatment, VAT_TREATMENTS } from "./invoice-compliance";
import { INVOICE_TAX_RATE, invoiceThemes } from "./invoice";

const currency = z.string().regex(/^[A-Z]{3}$/);
const paymentTerms = z.number().int().min(0).max(365);
const taxRate = z.number().finite().min(0).max(100);
const text = (length: number) => z.string().trim().min(1).max(length).nullable().optional();

export const commonBillingPreferences = z.object({
  description: text(2000).describe("Suggested first line description."),
  notes: text(5000).describe("Default text printed on the invoice."),
  vatNotice: text(400).describe("Legal basis for exempt VAT where applicable."),
  operationType: z.enum(["Services", "Goods", "Mixed"]).nullable().optional(),
  showUnitPrice: z.boolean().nullable().optional().describe("Display option for draft PDFs. Mandatory issued-invoice detail takes precedence."),
  pdfTheme: z.enum(invoiceThemes).nullable().optional(),
}).strict();

export const clientBillingPreferences = commonBillingPreferences.extend({
  issuerId: z.string().min(1).max(120).nullable().optional(),
  currency: currency.nullable().optional(),
  paymentTerms: paymentTerms.nullable().optional(),
  taxRate: taxRate.nullable().optional(),
  vatTreatment: z.enum(VAT_TREATMENTS).nullable().optional(),
  paymentMethod: z.enum(INVOICE_PAYMENT_METHODS).nullable().optional(),
  earlyDiscount: text(500),
  latePenaltyRate: taxRate.nullable().optional(),
});

export const issuerBillingPreferences = commonBillingPreferences.extend({
  paymentTerms: clientBillingPreferences.shape.paymentTerms,
  taxRate: clientBillingPreferences.shape.taxRate,
});

export const applicationBillingPreferences = commonBillingPreferences.extend({
  paymentMethod: clientBillingPreferences.shape.paymentMethod,
  earlyDiscount: clientBillingPreferences.shape.earlyDiscount,
  reminderDaysBeforeDue: z.number().int().min(0).max(60).nullable().optional(),
  reminderDaysAfterDue: z.number().int().min(1).max(365).nullable().optional(),
  invoiceEmailSubject: text(160),
  invoiceEmailBody: text(5000),
  reminderSubject: text(160),
  reminderBody: text(5000),
});

type Common = z.infer<typeof commonBillingPreferences>;
type ClientPreferences = z.infer<typeof clientBillingPreferences>;
type Source = "invoice" | "contract" | "client" | "issuer" | "application";
type Candidate<T> = [T | null | undefined, Source];

function inherit<T>(...candidates: Candidate<T>[]) {
  const match = candidates.find(([value]) => value != null);
  return { value: match?.[0] ?? null, source: match?.[1] ?? null };
}

export function readPreferences<T>(schema: z.ZodType<T>, value: unknown): Partial<T> {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

export function chooseIssuerId(invoiceId: string | null | undefined, contract: { issuerId?: string | null } | null | undefined,
  client: { country?: string | null; billingPreferences?: unknown } | null | undefined, defaultIssuerId?: string | null) {
  const preferences = readPreferences(clientBillingPreferences, client?.billingPreferences);
  // An unreviewed contract still needs its legal entity verified against the signed agreement.
  return inherit([invoiceId, "invoice"], [contract?.issuerId, "contract"],
    [contract ? null : preferences.issuerId, "client"],
    [contract || !isFrench(client?.country) ? null : defaultIssuerId, "application"]);
}

type Overrides = Omit<ClientPreferences, "paymentTerms" | "taxRate" | "description"> & { purchaseOrder?: string | null; purchaseOrderRequired?: boolean | null };
type Terms = Pick<ClientPreferences, "currency" | "paymentTerms" | "earlyDiscount" | "latePenaltyRate"> & {
  vatTreatment?: string | null; invoiceTaxRate?: number | null; title?: string; paymentMethod?: string | null;
  purchaseOrder?: string | null; purchaseOrderRequired?: boolean | null; billingPreferences?: unknown;
};
type Issuer = {
  defaultCurrency?: string | null; defaultVatTreatment?: string | null; paymentMethod?: string | null;
  earlyDiscount?: string | null; latePenaltyRate?: number | null; billingPreferences?: unknown; country?: string | null;
};
type Global = {
  defaultCurrency?: string | null; defaultPaymentTerms?: number | null; defaultTaxRate?: number | null; billingPreferences?: unknown;
};

export function effectiveBilling({ invoice, contract, client, issuer, application }: {
  invoice?: Overrides; contract?: Terms | null; client?: { billingPreferences?: unknown; purchaseOrderRequired?: boolean | null } | null;
  issuer?: Issuer | null; application?: Global | null;
}) {
  const cp = readPreferences(commonBillingPreferences, contract?.billingPreferences);
  const customer = readPreferences(clientBillingPreferences, client?.billingPreferences);
  const legal = readPreferences(issuerBillingPreferences, issuer?.billingPreferences);
  const global = readPreferences(applicationBillingPreferences, application?.billingPreferences);
  const common = <K extends keyof Common>(key: K, explicit?: Common[K]) =>
    inherit([explicit, "invoice"], [cp[key], "contract"], [customer[key], "client"], [legal[key], "issuer"], [global[key], "application"]);
  const order = inherit([invoice?.purchaseOrder?.trim() || null, "invoice"], [contract?.purchaseOrder?.trim() || null, "contract"]);
  // A known order or an agreement requiring one cannot be cleared with an invoice preference.
  const purchaseOrderRequired = order.value ? { value: true, source: order.source } : inherit(
    [contract?.purchaseOrderRequired === true ? true : null, "contract"],
    [invoice?.purchaseOrderRequired, "invoice"], [contract?.purchaseOrderRequired, "contract"], [client?.purchaseOrderRequired, "client"]);

  return {
    currency: inherit([invoice?.currency, "invoice"], [contract?.currency, "contract"], [customer.currency, "client"],
      [issuer?.defaultCurrency, "issuer"], [application?.defaultCurrency ?? "EUR", "application"]),
    paymentTerms: inherit([contract?.paymentTerms, "contract"], [customer.paymentTerms, "client"], [legal.paymentTerms, "issuer"],
      [application?.defaultPaymentTerms ?? 30, "application"]),
    vatTreatment: inherit([invoice?.vatTreatment, "invoice"], [resolveVatTreatment(contract?.vatTreatment), "contract"],
      [customer.vatTreatment, "client"], [resolveVatTreatment(issuer?.defaultVatTreatment), "issuer"]),
    taxRate: inherit([contract?.invoiceTaxRate, "contract"], [customer.taxRate, "client"], [legal.taxRate, "issuer"],
      [application?.defaultTaxRate ?? INVOICE_TAX_RATE, "application"]),
    paymentMethod: inherit([invoice?.paymentMethod, "invoice"],
      [INVOICE_PAYMENT_METHODS.find((method) => method === contract?.paymentMethod), "contract"],
      [customer.paymentMethod, "client"], [INVOICE_PAYMENT_METHODS.find((method) => method === issuer?.paymentMethod), "issuer"],
      [global.paymentMethod, "application"]),
    earlyDiscount: inherit([invoice?.earlyDiscount, "invoice"], [contract?.earlyDiscount, "contract"],
      [customer.earlyDiscount, "client"], [issuer?.earlyDiscount, "issuer"], [global.earlyDiscount, "application"]),
    latePenaltyRate: inherit([invoice?.latePenaltyRate, "invoice"], [contract?.latePenaltyRate, "contract"],
      [customer.latePenaltyRate, "client"], [issuer?.latePenaltyRate, "issuer"]),
    purchaseOrder: order,
    purchaseOrderRequired,
    operationType: common("operationType", invoice?.operationType),
    vatNotice: common("vatNotice", invoice?.vatNotice),
    showUnitPrice: common("showUnitPrice", invoice?.showUnitPrice),
    pdfTheme: common("pdfTheme", invoice?.pdfTheme),
    notes: common("notes", invoice?.notes),
    description: inherit([cp.description ?? contract?.title, "contract"], [customer.description, "client"],
      [legal.description, "issuer"], [global.description, "application"]),
  };
}
