import { z } from "zod";
import { getInvoiceLogo } from "@/lib/invoice";
import { CONTRACT_PENALTY_BASES, INVOICE_PAYMENT_METHODS, isFrench, registrationDigits, validSiren, validSiret, VAT_TREATMENTS } from "@/lib/invoice-compliance";
import { BILLING_CATEGORIES, BILLING_MODES, INSTALLMENT_TREATMENTS, RecurringTermsFields } from "@/lib/contract-billing";

export const LoginSchema = z.object({
  email: z.string().email("Please enter a valid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
});
export type LoginInput = z.infer<typeof LoginSchema>;

export const UpdateProfileSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  email: z.string().email("Please enter a valid email address"),
});
export type UpdateProfileInput = z.infer<typeof UpdateProfileSchema>;

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "New password must be at least 8 characters"),
  confirmPassword: z.string().min(8, "Confirm password is required"),
}).refine((data) => data.newPassword === data.confirmPassword, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordSchema>;

export const ClientSchema = z.object({
  companyName: z.string().min(2, "Company name is required"),
  contactName: z.string().optional().nullable(),
  email: z.string().email("Valid email is required"),
  phone: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  city: z.string().optional().nullable(),
  postalCode: z.string().optional().nullable(),
  country: z.string().default("France"),
  vatNumber: z.string().optional().nullable(),
  siret: z.string().optional().nullable(),
  siren: z.string().optional().nullable(),
  customerType: z.enum(["Business", "Consumer", "Public"]).optional().nullable(),
  purchaseOrderRequired: z.boolean().optional().nullable(),
  billingAddress: z.string().max(500).optional().nullable(),
  notes: z.string().optional().nullable(),
});
export type ClientInput = z.infer<typeof ClientSchema>;

export const ContractSchema = z.object({
  clientId: z.string().min(1, "Client is required"),
  title: z.string().min(2, "Contract title is required"),
  contractNumber: z.string().min(2, "Contract number is required"),
  description: z.string().optional().nullable(),
  startDate: z.string().min(1, "Start date is required"),
  endDate: z.string().optional().nullable(),
  renewalDate: z.string().optional().nullable(),
  amount: z.coerce.number().min(0, "Amount must be greater than or equal to 0"),
  currency: z.string().default("EUR"),
  billingFrequency: z.enum(["One-time", "Monthly", "Quarterly", "Yearly"]).default("Monthly"),
  paymentTerms: z.coerce.number().int().min(0).default(30),
  issuerId: z.string().optional().nullable(),
  vatTreatment: z.enum(VAT_TREATMENTS).optional().nullable(),
  invoiceTaxRate: z.number().finite().min(0).max(100).optional().nullable(),
  earlyDiscount: z.string().max(1000).optional().nullable(),
  latePenaltyRate: z.number().finite().min(0).max(100).optional().nullable(),
  latePenaltyBasis: z.enum(CONTRACT_PENALTY_BASES).optional().nullable(),
  paymentMethod: z.enum(INVOICE_PAYMENT_METHODS).optional().nullable(),
  purchaseOrder: z.string().max(120).optional().nullable(),
  purchaseOrderRequired: z.boolean().optional().nullable(),
  recurringInvoiceTerms: RecurringTermsFields.optional().nullable(),
  status: z.enum(["Draft", "Active", "ExpiringSoon", "Expired", "Terminated"]).default("Active"),
  signedDate: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  fileUrl: z.string().optional().nullable(),
  autoSetupRecurring: z.boolean().default(false),
});
export type ContractInput = z.infer<typeof ContractSchema>;

export const DocumentClassification = z.object({
  type: z.enum(["Contract", "SignedContract", "Invoice", "Receipt", "Quote", "TaxDocument", "Identification", "Other"]).optional(),
  clientId: z.string().min(1).max(120).nullable().optional(),
  contractId: z.string().min(1).max(120).nullable().optional(),
  invoiceId: z.string().min(1).max(120).nullable().optional(),
  paymentId: z.string().min(1).max(120).nullable().optional(),
}).strict();

export const RecurringScheduleFields = z.object({
  contractId: z.string().min(1).max(120),
  frequency: z.enum(["Monthly", "Quarterly", "Yearly"]),
  nextInvoiceDate: z.string().date(),
  amount: z.number().finite().positive().max(999_999_999),
  active: z.boolean(),
  automaticDrafts: z.boolean(),
}).strict();

export const RenewContractSchema = z.object({
  contractId: z.string().min(1, "Existing contract ID is required"),
  title: z.string().min(2, "Contract title is required"),
  contractNumber: z.string().min(2, "Contract number is required"),
  startDate: z.string().min(1, "Start date is required"),
  endDate: z.string().optional().nullable(),
  renewalDate: z.string().optional().nullable(),
  amount: z.coerce.number().min(0, "Amount must be at least 0"),
  billingFrequency: z.enum(["One-time", "Monthly", "Quarterly", "Yearly"]).default("Monthly"),
  paymentTerms: z.coerce.number().int().default(30),
  notes: z.string().optional().nullable(),
  fileUrl: z.string().optional().nullable(),
});
export type RenewContractInput = z.infer<typeof RenewContractSchema>;

export const invoiceDate = z.string().refine((value) => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return date.toISOString().slice(0, 10) === value;
  return z.string().datetime({ offset: true }).safeParse(value).success;
}, "Enter a valid invoice date");

export const InvoiceItemSchema = z.object({
  description: z.string().trim().min(1, "Line item description is required").max(2000),
  quantity: z.coerce.number().finite().min(0.01, "Quantity must be greater than 0"),
  unitPrice: z.coerce.number().finite().min(0, "Unit price must be at least 0"),
  taxRate: z.coerce.number().finite().min(0).max(100).default(0),
  discount: z.coerce.number().finite().min(0).optional(),
  billingCategory: z.enum(BILLING_CATEGORIES).optional().nullable(),
  performanceDate: invoiceDate.optional().nullable(),
  approvalEvidence: z.string().trim().min(10).max(2000).optional().nullable(),
});
export type InvoiceItemInput = z.infer<typeof InvoiceItemSchema>;

export const SaveInvoiceSchema = z.object({
  invoiceNumber: z.string().min(1, "Invoice number is required"),
  clientId: z.string().min(1, "Client is required"),
  contractId: z.string().optional().nullable(),
  issueDate: z.string().min(1, "Issue date is required"),
  dueDate: z.string().min(1, "Due date is required"),
  currency: z.string().default("EUR"),
  subtotal: z.coerce.number().min(0, "Subtotal must be at least 0"),
  taxRate: z.coerce.number().finite().min(0).max(100).default(0),
  taxAmount: z.coerce.number().min(0).default(0),
  total: z.coerce.number().min(0, "Total amount must be at least 0"),
  status: z.enum(["Draft", "Sent", "Paid", "PartiallyPaid", "Overdue", "Cancelled"]).default("Sent"),
  paymentDate: z.string().optional().nullable(),
  paymentMethod: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  billingPeriodStart: z.string().optional().nullable(),
  billingPeriodEnd: z.string().optional().nullable(),
});
export type SaveInvoiceInput = z.infer<typeof SaveInvoiceSchema>;

export const InvoiceFields = z.object({
  clientId: z.string().min(1, "Client is required"),
  contractId: z.string().optional().nullable(),
  invoiceNumber: z.string().trim().min(1, "Invoice number is required").max(100).optional(),
  issueDate: invoiceDate,
  dueDate: invoiceDate.optional(),
  currency: z.string().regex(/^[A-Z]{3}$/, "Choose a valid currency").optional(),
  notes: z.string().max(5000).optional().nullable(),
  billingPeriodStart: invoiceDate.optional().nullable(),
  billingPeriodEnd: invoiceDate.optional().nullable(),
  showUnitPrice: z.boolean().optional(),
  vatNotice: z.string().trim().max(400).optional().nullable(),
  vatTreatment: z.enum(VAT_TREATMENTS).optional().nullable(),
  issuerId: z.string().min(1).optional().nullable(),
  serviceDate: invoiceDate.optional().nullable(),
  advancePaymentDate: invoiceDate.optional().nullable(),
  billingMode: z.enum(BILLING_MODES).optional().nullable(),
  installmentSlot: z.number().int().min(1).max(31).optional().nullable(),
  installmentTreatment: z.enum(INSTALLMENT_TREATMENTS).optional().nullable(),
  installmentEvidence: z.string().trim().min(10).max(2000).optional().nullable(),
  serviceApprovalEvidence: z.string().trim().min(10).max(2000).optional().nullable(),
  advanceInvoiceId: z.string().min(1).optional().nullable(),
  purchaseOrder: z.string().trim().max(120).optional().nullable(),
  purchaseOrderRequired: z.boolean().optional().nullable(),
  paymentMethod: z.enum(INVOICE_PAYMENT_METHODS).optional().nullable(),
  operationType: z.enum(["Services", "Goods", "Mixed"]).optional().nullable(),
  deliveryAddress: z.string().trim().max(500).optional().nullable(),
  vatOnDebits: z.boolean().optional().nullable(),
  earlyDiscount: z.string().trim().max(1000).optional().nullable(),
  latePenaltyRate: z.number().finite().min(0).max(100).optional().nullable(),
  items: z.array(InvoiceItemSchema.extend({
    description: z.string().trim().max(2000).default(""),
    quantity: z.coerce.number().finite().min(0).default(0),
    unitPrice: z.coerce.number().finite().min(0).default(0),
    taxRate: InvoiceItemSchema.shape.taxRate.removeDefault().optional(),
  })).max(100),
});

export const InvoiceSchema = InvoiceFields.refine(({ issueDate, dueDate }) => !dueDate || new Date(dueDate) >= new Date(issueDate), {
  message: "Due date must be on or after the issue date",
  path: ["dueDate"],
}).refine(({ billingPeriodStart, billingPeriodEnd }) => (
  !billingPeriodStart || !billingPeriodEnd || new Date(billingPeriodEnd) >= new Date(billingPeriodStart)
), {
  message: "Billing period end must be on or after its start",
  path: ["billingPeriodEnd"],
});
export type InvoiceInput = z.infer<typeof InvoiceSchema>;

export const ContractAdvanceReceiptFields = z.object({
  receivedOn: invoiceDate,
  amount: z.number().finite().positive().max(999_999_999),
  reference: z.string().trim().min(1).max(160),
  evidence: z.string().trim().min(10).max(2000),
}).strict();

export const PrepareInstallmentFields = z.object({
  contractId: z.string().min(1),
  periodDay: invoiceDate,
  slot: z.number().int().min(1).max(31),
  changes: InvoiceFields.pick({ issueDate: true, notes: true, serviceDate: true, serviceApprovalEvidence: true }).partial().strict().optional(),
  additionalItems: InvoiceFields.shape.items.optional(),
}).strict();

export const HistoricalInstallmentFields = z.object({
  invoiceId: z.string().min(1),
  periodDay: invoiceDate,
  slot: z.number().int().min(1).max(31).nullable(),
  amount: z.number().finite().min(0).max(999_999_999),
  evidence: z.string().trim().min(15).max(2000),
}).strict();

export const PaymentSchema = z.object({
  invoiceId: z.string().min(1, "Invoice ID is required"),
  amount: z.coerce.number().min(0.01, "Payment amount must be greater than 0"),
  paymentDate: z.string().min(1, "Payment date is required"),
  paymentMethod: z.enum(["BankTransfer", "Cash", "Card", "PayPal", "Other"]).default("BankTransfer"),
  reference: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});
export type PaymentInput = z.infer<typeof PaymentSchema>;

export const UpdateInvoicePaymentDateSchema = z.object({
  invoiceId: z.string().min(1, "Invoice ID is required"),
  paymentDate: z.string().min(1, "Payment date is required"),
});
export type UpdateInvoicePaymentDateInput = z.infer<typeof UpdateInvoicePaymentDateSchema>;

export const UpdatePaymentDateSchema = z.object({
  paymentId: z.string().min(1, "Payment ID is required"),
  paymentDate: z.string().min(1, "Payment date is required"),
});
export type UpdatePaymentDateInput = z.infer<typeof UpdatePaymentDateSchema>;

export const CompanySettingsSchema = z.object({
  companyName: z.string().min(2, "Company name is required"),
  logo: z.string().refine((value) => Boolean(getInvoiceLogo(value)), "Choose a PNG or JPEG logo up to 1 MB").optional().nullable(),
  address: z.string().optional().nullable(),
  city: z.string().optional().nullable(),
  postalCode: z.string().optional().nullable(),
  country: z.string().default("France"),
  email: z.string().email("Valid email is required").or(z.literal("")).nullable().optional(),
  phone: z.string().optional().nullable(),
  website: z.string().optional().nullable(),
  siret: z.string().optional().nullable(),
  vatNumber: z.string().optional().nullable(),
  bankName: z.string().trim().max(100).optional().nullable(),
  iban: z.string().optional().nullable(),
  bic: z.string().optional().nullable(),
  defaultCurrency: z.string().default("EUR"),
  defaultTaxRate: z.coerce.number().min(0).default(20),
  estimatedTaxRate: z.number().finite()
    .min(0, "Estimated tax rate must be at least 0%")
    .max(100, "Estimated tax rate must be at most 100%")
    .nullable().optional(),
  defaultPaymentTerms: z.coerce.number().int().min(0).default(30),
  invoicePrefix: z.string().min(1).default("INV"),
  invoiceNotes: z.string().optional().nullable(),
});
export type CompanySettingsInput = z.infer<typeof CompanySettingsSchema>;

const legalText = z.string().trim().max(500).optional().nullable();

export const IssuerFields = z.object({
  legalName: z.string().trim().min(2).max(200),
  legalForm: z.string().trim().min(2).max(80),
  companyName: z.string().trim().max(200).optional(),
  country: z.string().trim().min(2).max(100),
  businessSize: z.enum(["Micro", "SME", "ETI", "Large"]).optional().nullable(),
  address: legalText,
  billingAddress: legalText,
  postalCode: legalText,
  city: legalText,
  siren: legalText,
  siret: legalText,
  vatNumber: legalText,
  registration: legalText,
  shareCapital: legalText,
  email: z.string().email().or(z.literal("")).optional().nullable(),
  phone: legalText,
  bankName: legalText,
  iban: legalText,
  bic: legalText,
  logo: CompanySettingsSchema.shape.logo,
  defaultVatTreatment: z.enum(VAT_TREATMENTS).optional().nullable(),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/).optional().nullable(),
  paymentMethod: z.enum(INVOICE_PAYMENT_METHODS).optional().nullable(),
  earlyDiscount: legalText,
  latePenaltyRate: z.number().finite().min(0).max(100).optional().nullable(),
  sequencePrefix: z.string().trim().regex(/^[A-Z][A-Z0-9-]{0,20}$/),
});

export const IssuerSchema = IssuerFields.superRefine((data, ctx) => {
  if (!isFrench(data.country)) return;
  const siren = registrationDigits(data.siren);
  const siret = registrationDigits(data.siret);
  if (siren && !validSiren(siren)) ctx.addIssue({ code: "custom", path: ["siren"], message: "Invalid French SIREN." });
  if (siret && (!validSiret(siret) || (siren && !siret.startsWith(siren)))) {
    ctx.addIssue({ code: "custom", path: ["siret"], message: "Invalid French SIRET or inconsistent SIREN." });
  }
});

export const PenaltyPeriodSchema = z.object({
  startsOn: invoiceDate.refine((value) => /^\d{4}-(01|07)-01$/.test(value), "Use January 1 or July 1."),
  ecbRate: z.number().finite().min(-10).max(100),
  legalRate: z.number().finite().min(0).max(100),
  sourceUrl: z.string().url().refine((value) => {
    const url = URL.canParse(value) ? new URL(value) : null;
    return url?.protocol === "https:" && !url.username && !url.password && /(^|\.)(gouv\.fr|europa\.eu)$/.test(url.hostname);
  }, "Enter an official source URL."),
});

export const ContractInvoiceTermsFields = ContractSchema.pick({
  issuerId: true, currency: true, vatTreatment: true, invoiceTaxRate: true, paymentTerms: true,
  paymentMethod: true, earlyDiscount: true, latePenaltyRate: true, latePenaltyBasis: true,
  purchaseOrder: true, purchaseOrderRequired: true,
  recurringInvoiceTerms: true,
}).extend({ paymentTerms: z.number().int().min(0) }).partial().strict();

export const NumberingCutoverFields = z.object({
  lastNumber: z.number().int().min(0).max(2_000_000_000),
  lastIssueDate: invoiceDate.nullable(),
  reason: z.string().trim().min(15).max(2000),
}).strict();
