import { calculateInvoiceTotals, calculateItemTotal, roundMoney } from "./financial";

export const VAT_TREATMENTS = ["Franchise", "Standard", "ReverseCharge", "Exempt"] as const;
export const INVOICE_PAYMENT_METHODS = ["BankTransfer", "Card", "Cash", "PayPal", "Cheque", "DirectDebit"] as const;
export const CONTRACT_PENALTY_BASES = ["StatutoryDefault", "Fixed", "LegalInterest", "RequiresReview"] as const;
export const INVOICE_PAYMENT_LABELS: Record<string, string> = {
  BankTransfer: "Virement bancaire", Card: "Carte bancaire", Cash: "Espèces", PayPal: "PayPal", Cheque: "Chèque", DirectDebit: "Prélèvement",
};
export const FRANCHISE_CIBS = "TVA non applicable, art. L. 223 et s. du code des impositions sur les biens et services (CIBS).";
export const FRANCHISE_CGI = "TVA non applicable, art. 293 B du code général des impôts (CGI).";
export const CIBS_START = "2026-09-01";
export const CGI_TOLERANCE_END = "2027-12-31";
export const EI_START = "2022-05-15";
export const PAYMENT_SOURCE = "https://entreprendre.service-public.gouv.fr/vosdroits/F23211";

export type Party = {
  companyName: string;
  country?: string | null;
  address?: string | null;
  billingAddress?: string | null;
  postalCode?: string | null;
  city?: string | null;
  siren?: string | null;
  siret?: string | null;
  vatNumber?: string | null;
  email?: string | null;
  phone?: string | null;
};

export type LegalIssuer = Party & {
  legalName: string;
  legalForm: string;
  businessSize?: string | null;
  registration?: string | null;
  shareCapital?: string | null;
  earlyDiscount?: string | null;
  latePenaltyRate?: number | null;
  paymentMethod?: string | null;
  cutoverApprovedAt?: Date | null;
};

export type ComplianceItem = {
  description: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  taxRate: number;
  total?: number;
};

type DateValue = Date | string | null | undefined;

export type ComplianceInvoice = {
  issueDate: DateValue;
  dueDate: DateValue;
  serviceDate?: DateValue;
  advancePaymentDate?: DateValue;
  billingPeriodStart?: DateValue;
  billingPeriodEnd?: DateValue;
  purchaseOrder?: string | null;
  purchaseOrderRequired?: boolean | null;
  operationType?: string | null;
  vatOnDebits?: boolean | null;
  vatTreatment?: string | null;
  vatNotice?: string | null;
  earlyDiscount?: string | null;
  latePenaltyRate?: number | null;
  latePenaltyBasis?: string | null;
  paymentMethod?: string | null;
  currency: string;
  subtotal: number;
  total: number;
  taxAmount: number;
  kind?: string;
};

export type PenaltyPeriod = { startsOn: Date | string; ecbRate: number; legalRate: number; sourceUrl: string };
export type ComplianceFinding = {
  code: string;
  message: string;
  severity: "Error" | "Warning" | "Review" | "Unavailable";
  requirement?: "French law" | "Contract" | "BillFlow safeguard" | "Business preference";
  fields?: string[];
  mcpTools?: string[];
  values?: Record<string, string | number | null>;
};

const draftFields: Record<string, string[]> = {
  issue_date: ["issueDate"], due_date: ["dueDate"], service_date: ["serviceDate", "items.performanceDate"],
  future_service: ["serviceDate", "advancePaymentDate", "items.performanceDate"], service_period: ["billingPeriodStart", "billingPeriodEnd"],
  purchase_order: ["purchaseOrder"], operation_type: ["operationType"], line_items: ["items"], line_vat_rate: ["items.taxRate"],
  vat_treatment: ["vatTreatment"], line_vat_treatment: ["vatTreatment", "items.taxRate"], exemption_basis: ["vatNotice"],
  early_discount: ["earlyDiscount"], payment_method: ["paymentMethod"], totals: ["items"], vat_currency: ["currency", "taxAmount"],
  service_approval: ["serviceApprovalEvidence"], supplementary_evidence: ["items.performanceDate", "items.approvalEvidence"],
  installment_schedule: ["installmentSlot", "billingPeriodStart", "billingPeriodEnd", "currency", "items.billingCategory"],
  installment_approval: ["installmentTreatment", "installmentEvidence"], installment_partial: ["installmentTreatment", "items"],
  installment_deviation: ["items"], contract_due_date: ["dueDate"], unclassified_charge: ["items.billingCategory"],
  advance_mode: ["billingMode", "advancePaymentDate"], advance_installment: ["installmentSlot"], advance_deduction: ["advanceInvoiceId"],
  advance_installment_date: ["issueDate", "installmentSlot"], billing_mode: ["billingMode"],
};

const legalFindings = new Set([
  "issue_date", "due_date", "service_date", "future_service", "purchase_order", "client_identity", "client_address", "client_siren",
  "issuer_identity", "issuer_address", "issuer_siren", "issuer_vat_id", "company_registration", "line_items", "vat_treatment",
  "line_vat_rate", "line_vat_treatment", "reverse_charge_ids", "exemption_basis", "early_discount", "penalty_conflict",
  "penalty_period", "public_customer", "consumer_goods", "electronic_invoice", "operation_type", "vat_currency",
  "sequence_date", "sequence_number",
]);
const contractFindings = new Set([
  "contract_issuer", "contract_issuer_unknown", "contract_penalty_review", "contract_penalty_conflict", "service_approval",
  "installment_schedule", "installment_approval", "advance_eligibility", "advance_installment_date", "additional_charge_terms",
  "supplementary_evidence", "contract_due_date",
]);

export function explainIssuanceFinding(finding: ComplianceFinding): ComplianceFinding {
  const { code, severity } = finding;
  const requirement = legalFindings.has(code) ? "French law" : contractFindings.has(code) ? "Contract"
    : severity === "Warning" ? "Business preference" : "BillFlow safeguard";
  let fields = draftFields[code];
  let mcpTools = fields ? ["update_invoice"] : [];
  if (code.startsWith("client_")) {
    const field = code.slice(7);
    fields = [`client.${field === "type" ? "customerType" : field === "identity" ? "companyName" : field}`];
    mcpTools = ["update_client"];
  } else if (code.startsWith("issuer_") || code === "company_registration") {
    fields = code === "issuer_unknown" || code === "issuer_archived" ? ["issuerId"] : [`issuer.${code.slice(7)}`];
    if (code === "company_registration") fields = ["issuer.registration", "issuer.shareCapital"];
    mcpTools = ["update_invoice", "update_invoice_issuer"];
  } else if (code.startsWith("sequence_")) {
    fields = ["issuer.sequencePrefix", "issuer.sequenceNumber", "issuer.lastIssueDate"];
    mcpTools = ["get_invoice_issuer", "preview_numbering_cutover", "update_invoice"];
  } else if (code === "penalty_period") {
    fields = ["issueDate", "penaltyPeriod"];
    mcpTools = ["list_payment_rate_periods", "create_payment_rate_period"];
  } else if (code.startsWith("contract_") || code === "additional_charge_terms" || code === "advance_eligibility" || code === "penalty_conflict") {
    fields ??= ["contractId", "contract.invoiceTerms"];
    mcpTools = ["get_contract_invoice_terms", "update_contract_invoice_terms", ...mcpTools];
  } else if (["advance_receipt", "advance_reconciliation", "advance_partial_receipt"].includes(code)) {
    fields = ["advancePaymentDate", "advanceInvoiceId", "paymentRequest.receipts"];
    mcpTools = ["get_contract_payment_request", "record_contract_advance", "cancel_contract_payment_request", "update_invoice"];
  } else if (code === "historical_installment_review" || code === "duplicate_installment") {
    fields = ["installmentSlot", "billingPeriodStart"];
    mcpTools = ["list_contract_installments", ...(code === "historical_installment_review" ? ["review_historical_installment"] : ["update_invoice"])];
  } else if (["public_customer", "electronic_invoice", "consumer_goods"].includes(code)) {
    fields = ["client.customerType", "issuer.businessSize", "operationType"];
  } else if (code === "reverse_charge_ids") {
    fields = ["client.vatNumber", "issuer.vatNumber"];
    mcpTools = ["update_client", "update_invoice_issuer"];
  }
  return { ...finding, requirement, fields: fields ?? [], mcpTools };
}

export const verifiedPenaltyPeriods: PenaltyPeriod[] = [
  { startsOn: "2026-07-01", ecbRate: 2.4, legalRate: 2.75, sourceUrl: PAYMENT_SOURCE },
];

export function dateKey(value: DateValue) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : "";
}

export function frenchDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (key: string) => parts.find(({ type }) => type === key)?.value;
  return [part("year"), part("month"), part("day")].join("-");
}

export function isFrench(country?: string | null) {
  return ["fr", "fra", "france"].includes(country?.trim().toLowerCase() ?? "");
}

export function isIndividualIssuer(form?: string | null) {
  return /^(ei|entrepreneur individuel)$/i.test(form?.trim() ?? "");
}

export function registrationDigits(value?: string | null) {
  return value?.replace(/\s/g, "") || "";
}

function luhn(value: string) {
  return Array.from(value).reverse().reduce((sum, digit, index) => {
    const weighted = Number(digit) * (index % 2 === 0 ? 1 : 2);
    return sum + (weighted > 9 ? weighted - 9 : weighted);
  }, 0) % 10 === 0;
}

export function validSiren(value?: string | null) {
  const digits = registrationDigits(value);
  return /^\d{9}$/.test(digits) && digits !== "000000000" && luhn(digits);
}

export function validSiret(value?: string | null) {
  const digits = registrationDigits(value);
  if (!/^\d{14}$/.test(digits) || !validSiren(digits.slice(0, 9))) return false;
  // La Poste uses a separate check for its establishment numbers.
  return luhn(digits) || (digits.startsWith("356000000") && [...digits].reduce((sum, digit) => sum + Number(digit), 0) % 5 === 0);
}

export function vatId(value?: string | null) {
  return value?.toUpperCase().replace(/\s/g, "") ?? "";
}

function validVat(value?: string | null) {
  const number = vatId(value);
  return number.startsWith("FR") ? /^FR[A-Z0-9]{2}\d{9}$/.test(number) && validSiren(number.slice(4)) : /^[A-Z]{2}[A-Z0-9]{4,14}$/.test(number);
}

export function normalizeBillingPhone(value?: string | null, country?: string | null) {
  if (!value?.trim()) return null;
  let compact = value.trim().replace(/^(\+33|0033)\s*\(0\)/, "$1").replace(/[\s().-]/g, "");
  if (compact.startsWith("00")) compact = "+" + compact.slice(2);
  if (isFrench(country)) {
    compact = compact.replace(/^\+{2,}(?=33\d)/, "+");
    if (/^0[1-9]\d{8}$/.test(compact)) compact = "+33" + compact.slice(1);
    if (/^\+33[1-9]\d{8}$/.test(compact)) return compact.replace(/^(\+33)(\d)(\d{2})(\d{2})(\d{2})(\d{2})$/, "$1 $2 $3 $4 $5 $6");
    if (compact.startsWith("+33")) return null;
  }
  return /^\+[1-9]\d{7,14}$/.test(compact) ? compact : null;
}

export function resolveVatTreatment(explicit?: string | null, legacy?: string | null) {
  if (explicit) return explicit;
  if (legacy === "exemption" || legacy === "cibsExemption") return "Franchise";
  if (legacy === "reverseCharge") return "ReverseCharge";
  return null;
}

export function invoiceVatLegend(invoice: ComplianceInvoice) {
  switch (resolveVatTreatment(invoice.vatTreatment, invoice.vatNotice)) {
    case "Franchise": return dateKey(invoice.issueDate) < CIBS_START ? FRANCHISE_CGI : FRANCHISE_CIBS;
    case "ReverseCharge": return "Autoliquidation" + (invoice.vatNotice && invoice.vatNotice !== "reverseCharge" ? " — " + invoice.vatNotice : "");
    case "Exempt": return invoice.vatNotice?.trim() || null;
    default: return null;
  }
}

export function frenchPenaltyPeriod(value: DateValue, periods: PenaltyPeriod[]) {
  const date = dateKey(value);
  if (!date) return undefined;
  const semester = date.slice(0, 4) + (date.slice(5, 7) < "07" ? "-01-01" : "-07-01");
  return periods.find((period) => dateKey(period.startsOn) === semester) ??
    verifiedPenaltyPeriods.find((period) => dateKey(period.startsOn) === semester);
}

export function frenchPaymentConditions(invoice: ComplianceInvoice, issuer: LegalIssuer, period?: PenaltyPeriod) {
  const earlyDiscount = invoice.earlyDiscount?.trim() || issuer.earlyDiscount?.trim() || null;
  const basis = invoice.latePenaltyBasis;
  const contractRate = basis === "LegalInterest" ? period?.legalRate
    : basis === "StatutoryDefault" ? null : invoice.latePenaltyRate ?? (basis ? null : issuer.latePenaltyRate);
  const rate = contractRate ?? (!basis || basis === "StatutoryDefault" ? period && roundMoney(period.ecbRate + 10) : null) ?? null;
  const minimum = period ? roundMoney(period.legalRate * 3) : null;
  const validRate = rate != null && minimum != null && rate >= minimum && basis !== "RequiresReview";
  const conditions = [];
  if (earlyDiscount) conditions.push("Escompte pour paiement anticipé : " + earlyDiscount);
  if (validRate) {
    const percentage = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(rate);
    const formula = contractRate == null ? " (taux de refinancement de la BCE majoré de 10 points, révisé par semestre)" : "";
    conditions.push(`Pénalités de retard : ${percentage} % par an${formula}, exigibles dès le lendemain de l’échéance.`);
  }
  conditions.push("Indemnité forfaitaire pour frais de recouvrement en cas de retard de paiement : 40 €.");
  return { earlyDiscount, contractRate, rate, minimum, period, conditions, validRate };
}

export function validateInvoice(input: {
  invoice: ComplianceInvoice;
  issuer: LegalIssuer | null;
  client: Party & { customerType?: string | null };
  items: ComplianceItem[];
  penalty?: PenaltyPeriod;
  actualIssueDate?: string;
  checkLegacyServiceDates?: boolean;
}) {
  const { invoice, issuer, client, items, penalty, actualIssueDate } = input;
  const findings: ComplianceFinding[] = [];
  const add = (code: string, message: string, severity: ComplianceFinding["severity"] = "Error") => findings.push({ code, message, severity });
  const checkAddress = (party: Party, role: string) => {
    if (![party.address, party.city, party.postalCode, party.country].every((field) => field?.trim())) {
      add(`${role}_address`, `Enter the complete ${role} address, including postal code, city and country.`);
    }
  };
  const checkContact = (party: Party, role: string) => {
    if (party.phone && !normalizeBillingPhone(party.phone, party.country)) add(`${role}_phone`, `Check the ${role} phone number and country code.`, "Warning");
    if (party.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(party.email)) add(`${role}_email`, `Check the ${role} email address.`, "Warning");
  };
  const checkRegistration = (party: Party, role: string, required: boolean) => {
    if ((party.siren || required) && !validSiren(party.siren)) add(`${role}_siren`, `Enter a valid ${role} SIREN.`);
    if ((party.siret || role === "issuer") && !validSiret(party.siret)) add(`${role}_siret`, `Enter a valid ${role} SIRET.`);
    const siren = registrationDigits(party.siren);
    if (siren && party.siret && !registrationDigits(party.siret).startsWith(siren)) add(`${role}_registration`, `The ${role} SIRET must begin with its SIREN.`);
    if (party.vatNumber && (!validVat(party.vatNumber) || (siren && vatId(party.vatNumber).startsWith("FR") && !vatId(party.vatNumber).endsWith(siren)))) {
      add(`${role}_vat_id`, `Verify the ${role} VAT number against its registration.`);
    }
  };
  const issue = dateKey(invoice.issueDate);
  const due = dateKey(invoice.dueDate);
  if (!issue || (actualIssueDate && issue !== actualIssueDate)) add("issue_date", "Set the invoice date to the actual day of issuance in France.");
  if (!due || due < issue) add("due_date", "Set a payment deadline on or after the issue date.");
  const service = dateKey(invoice.serviceDate);
  const advance = dateKey(invoice.advancePaymentDate);
  const start = dateKey(invoice.billingPeriodStart);
  const end = dateKey(invoice.billingPeriodEnd);
  if (input.checkLegacyServiceDates !== false && ((!service && !advance && !(start && end)) || Boolean(start) !== Boolean(end) || (start && end < start))) {
    add("service_date", "Enter the actual service date, a complete service period, or the date the advance was received.");
  }
  if (input.checkLegacyServiceDates !== false && actualIssueDate && (service > actualIssueDate || advance > actualIssueDate || (!advance && !service && end > actualIssueDate))) {
    add("future_service", "Confirm the service period has ended or the advance has been received before issuance.");
  }
  if (invoice.purchaseOrderRequired && !invoice.purchaseOrder?.trim()) add("purchase_order", "Enter the purchase order number. The invoice must show the number when the customer issued an order.");
  if (!client.companyName.trim()) add("client_identity", "Enter the client’s full billing name.");
  if (!["Business", "Consumer", "Public"].includes(client.customerType ?? "")) add("client_type", "Confirm whether the client is a business, a consumer, or a public body.");
  if (client.customerType === "Public") add("public_customer", "Review the public-sector invoicing channel and purchase references before issuance.", "Review");
  if (client.customerType === "Consumer" && ["Goods", "Mixed"].includes(invoice.operationType ?? "")) {
    add("consumer_goods", "Review the consumer goods warranty and product-specific invoice notices before issuance.", "Review");
  }
  checkAddress(client, "client");
  checkContact(client, "client");
  if (!issuer) {
    add("issuer_unknown", "Select the legal issuer for this invoice.");
  } else {
    if (!isFrench(issuer.country)) add("issuer_jurisdiction", "This issuer requires a jurisdiction-specific invoicing policy.");
    if (!issuer.legalName.trim() || !issuer.legalForm.trim()) add("issuer_identity", "Set the issuer's legal name and form.");
    if (!isIndividualIssuer(issuer.legalForm) && (!issuer.registration?.trim() || !issuer.shareCapital?.trim())) {
      add("company_registration", "Enter the company's registration and share capital disclosures.");
    }
    if (!issuer.cutoverApprovedAt) add("sequence_cutover", "Approve the issuer's numbering cutover after reviewing its historical invoice sequence.");
    checkAddress(issuer, "issuer");
    checkContact(issuer, "issuer");
    if (isFrench(issuer.country)) checkRegistration(issuer, "issuer", true);
  }
  if (isFrench(client.country)) {
    const large = ["Large", "ETI"].includes(issuer?.businessSize ?? "");
    const registrationRequired = Boolean(issue && issue >= (large ? "2026-09-01" : "2027-09-01"));
    checkRegistration(client, "client", registrationRequired && client.customerType === "Business");
  }
  if (!items.length || items.some((item) => !item.description.trim() || !Number.isFinite(item.quantity) || item.quantity <= 0 ||
      !Number.isFinite(item.unitPrice) || item.unitPrice < 0 || !Number.isFinite(item.discount ?? 0) || (item.discount ?? 0) < 0 ||
      (item.discount ?? 0) > calculateItemTotal(item.quantity, item.unitPrice))) {
    add("line_items", "Enter the description, quantity, unit price and any applicable discount for each item.");
  }
  const treatment = resolveVatTreatment(invoice.vatTreatment, invoice.vatNotice);
  if (!VAT_TREATMENTS.some((value) => value === treatment)) add("vat_treatment", "Select the verified VAT treatment.");
  if (treatment === "Standard") {
    if (invoice.subtotal > 150 && !validVat(issuer?.vatNumber)) add("issuer_vat_id", "Enter the issuer's verified VAT number.");
    if (items.some((item) => !Number.isFinite(item.taxRate) || item.taxRate <= 0 || item.taxRate > 100)) add("line_vat_rate", "Set the VAT rate for every taxable line.");
  } else if (items.some((item) => item.taxRate !== 0) || invoice.taxAmount !== 0) {
    add("line_vat_treatment", "Review the VAT treatment and the tax applied to invoice lines.");
  }
  if (treatment === "ReverseCharge" && (!validVat(issuer?.vatNumber) || !validVat(client.vatNumber) || client.customerType !== "Business")) {
    add("reverse_charge_ids", "Confirm a business client and verified VAT numbers for both parties.");
  }
  if (treatment === "Exempt" && (!invoice.vatNotice?.trim() || ["exemption", "cibsExemption", "reverseCharge"].includes(invoice.vatNotice))) {
    add("exemption_basis", "Enter the specific legal basis for the VAT exemption.");
  }
  if (issuer && isFrench(issuer.country) && client.customerType === "Business") {
    const terms = frenchPaymentConditions(invoice, issuer, penalty);
    if (!terms.earlyDiscount) add("early_discount", "Enter the early-payment terms. Use « néant » when no discount is offered.");
    if (!invoice.paymentMethod && !issuer.paymentMethod) add("payment_method", "Add a payment method if the customer needs payment instructions.", "Warning");
    if (!terms.period) add("penalty_period", "Record the verified ECB and French legal rates for the issue-date semester.");
    if (invoice.latePenaltyBasis === "RequiresReview" || (invoice.latePenaltyBasis === "Fixed" && invoice.latePenaltyRate == null)) {
      add("contract_penalty_review", "Resolve the contract’s late-payment clause before selecting the rate to print.", "Review");
    } else if (terms.rate != null && terms.minimum != null && terms.rate < terms.minimum) {
      add("penalty_conflict", `Review the agreed late-payment rate of ${terms.rate} %. The applicable minimum is ${terms.minimum} %.`, "Review");
    }
    if (isFrench(client.country) && issue >= "2026-09-01") {
      if (!issuer.businessSize) add("issuer_size", "Confirm the issuer's business size for the French e-invoicing timetable.");
      const start = ["Large", "ETI"].includes(issuer.businessSize ?? "") ? "2026-09-01" : "2027-09-01";
      if (issue >= start && treatment !== "Exempt") add("electronic_invoice", "This domestic B2B invoice requires issuance through an approved e-invoicing platform.", "Review");
    }
  }
  if (!invoice.operationType) add("operation_type", "Identify whether the invoice covers services, goods, or both.");
  if (treatment === "Standard" && isFrench(issuer?.country) && invoice.currency !== "EUR") {
    add("vat_currency", "Review the French VAT amount in euros before issuing this foreign-currency invoice.", "Review");
  }
  const totals = calculateInvoiceTotals(items);
  const sign = invoice.kind === "CreditNote" ? -1 : 1;
  if (items.length && (roundMoney(invoice.subtotal * sign) !== totals.subtotal || roundMoney(invoice.taxAmount * sign) !== totals.taxAmount || roundMoney(invoice.total * sign) !== totals.total ||
      items.some((item) => item.total != null && roundMoney(item.total * sign) !== calculateItemTotal(item.quantity, item.unitPrice, item.discount)))) {
    add("totals", "Reconcile the recorded subtotal, VAT, line amounts and total with the invoice items.");
  }
  return findings;
}

export class InvoiceComplianceError extends Error {
  constructor(readonly findings: ComplianceFinding[]) {
    super(findings.map(({ message }) => message).join(" "));
    this.name = "InvoiceComplianceError";
  }
}
