import { INVOICE_PAYMENT_LABELS, isIndividualIssuer } from "./invoice-compliance";

/** Legacy default for records with no explicit tax rate. */
export const INVOICE_TAX_RATE = 0;

export const INVOICE_VAT_NOTICES = {
  exemption: "TVA non applicable, article 293 B du CGI",
  cibsExemption: "TVA non applicable, article L. 223-3 du Code des impositions des biens et des services (CIBS)",
  reverseCharge: "Autoliquidation — Article 196 de la directive 2006/112/CE",
} as const;

export function getInvoiceVatNotice(key: string | null | undefined): string | undefined {
  if (key === "exemption" || key === "cibsExemption" || key === "reverseCharge") return INVOICE_VAT_NOTICES[key];
}

export function getInvoiceLogo(logo?: string | null): string | undefined {
  if (logo && logo.length <= 1_400_000 && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(logo)) {
    return logo;
  }
}

export interface InvoiceParty {
  companyName: string;
  legalName?: string | null;
  legalForm?: string | null;
  siren?: string | null;
  registration?: string | null;
  shareCapital?: string | null;
  billingAddress?: string | null;
  contactName?: string | null;
  address?: string | null;
  city?: string | null;
  postalCode?: string | null;
  country?: string | null;
  email?: string | null;
  phone?: string | null;
  siret?: string | null;
  vatNumber?: string | null;
}

export type InvoiceCompany = InvoiceParty & {
  logo?: string | null;
  pdfTheme?: string | null;
  bankName?: string | null;
  iban?: string | null;
  bic?: string | null;
  invoiceNotes?: string | null;
};

export const invoicePaper = {
  ink: "#0f172a",
  text: "#475569",
  muted: "#64748b",
  accent: "#1e40af",
  surface: "#f5f7fa",
  border: "#dce4ef",
  divider: "#cbd5e1",
};

export const invoiceThemes = ["Blue", "Slate", "Green"] as const;

export function invoiceAccent(theme?: string | null) {
  if (theme === "Slate") return "#334155";
  if (theme === "Green") return "#166534";
  return invoicePaper.accent;
}

export const invoiceLabels = {
  issuer: "Émetteur",
  client: "Client / Facturation",
  billing: "Détails de facturation",
  description: "Description",
  quantity: "Qté",
  unitPrice: "Prix unit. HT",
  lineTotal: "Total HT",
  subtotal: "Total HT :",
  net: "Total Net à Payer :",
  bank: "Coordonnées bancaires pour le règlement",
  notes: "Conditions & notes",
};

function invoiceAddress(party: InvoiceParty) {
  const locality = [party.postalCode, party.city].filter(Boolean).join(" ");
  return [party.address, locality].filter(Boolean).join(", ");
}

export function invoicePartyBlock(party?: InvoiceParty) {
  const contact = party?.contactName?.trim();
  const form = isIndividualIssuer(party?.legalForm) ? "EI" : party?.legalForm;
  const company = party?.legalName ? [party.legalName, form].filter(Boolean).join(" ") : party?.companyName;
  const name = company || contact || "—";
  if (!party) return { name, details: [] };
  const normalize = (value?: string | null) => value?.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const secondaryName = party.legalName && normalize(party.companyName) !== normalize(party.legalName) ? party.companyName : contact;
  const address = [invoiceAddress(party), party.country].filter(Boolean).join(", ");
  const details = [
    normalize(secondaryName) !== normalize(name) ? secondaryName : null,
    address,
    party.billingAddress && normalize(party.billingAddress) !== normalize(address) && "Adresse de facturation : " + party.billingAddress,
    party.email && "Email : " + party.email,
    party.phone && "Tél : " + party.phone,
    party.siren && "SIREN : " + party.siren,
    party.siret && "SIRET : " + party.siret,
    party.vatNumber && "TVA Intra : " + party.vatNumber,
    party.registration,
    party.shareCapital && "Capital social : " + party.shareCapital,
  ].filter((value): value is string => Boolean(value));
  return { name, details };
}

export function invoiceBankDetails(company: InvoiceCompany): string[] {
  return [
    company.bankName && "Banque : " + company.bankName,
    company.iban && "IBAN : " + company.iban,
    company.bic && "BIC : " + company.bic,
  ].filter((value): value is string => Boolean(value));
}

export function invoiceFooter(company: InvoiceCompany): string {
  if (company.legalName) return invoicePartyBlock(company).name;
  return [
    company.legalName ? [company.legalName, company.legalForm].filter(Boolean).join(" ") : company.companyName,
    company.siret && "SIRET " + company.siret,
    invoiceAddress(company),
  ].filter(Boolean).join(" • ").replace(/\s+/g, " ");
}

function formatInvoiceDate(date?: string | Date | null): string {
  const value = date ? new Date(date) : null;
  return value && Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : "—";
}

export function invoiceBillingDetails(
  invoice: {
    issueDate: string | Date;
    dueDate: string | Date;
    billingPeriodStart?: string | Date | null;
    billingPeriodEnd?: string | Date | null;
    serviceDate?: string | Date | null;
    advancePaymentDate?: string | Date | null;
    purchaseOrder?: string | null;
    paymentMethod?: string | null;
    operationType?: string | null;
    deliveryAddress?: string | null;
  },
  company: InvoiceCompany,
  contract?: { title: string; contractNumber: string } | null,
) {
  const details = [
    { label: "Date d’émission", value: formatInvoiceDate(invoice.issueDate), emphasis: true },
    { label: "Date d’échéance", value: formatInvoiceDate(invoice.dueDate), emphasis: true },
  ];
  const paymentMethod = invoice.paymentMethod ?? (company.iban ? "BankTransfer" : null);
  if (paymentMethod && INVOICE_PAYMENT_LABELS[paymentMethod]) {
    details.push({ label: "Règlement", value: INVOICE_PAYMENT_LABELS[paymentMethod], emphasis: false });
  }
  if (contract) details.push({ label: "Contrat", value: contract.contractNumber + " · " + contract.title, emphasis: false });
  if (invoice.purchaseOrder) details.push({ label: "Bon de commande", value: invoice.purchaseOrder, emphasis: false });
  if (invoice.serviceDate) details.push({
    label: invoice.operationType === "Goods" ? "Date de livraison" : "Date de prestation",
    value: formatInvoiceDate(invoice.serviceDate), emphasis: false,
  });
  if (invoice.advancePaymentDate) details.push({ label: "Acompte reçu le", value: formatInvoiceDate(invoice.advancePaymentDate), emphasis: false });
  const operations: Record<string, string> = { Services: "Prestations de services", Goods: "Livraisons de biens", Mixed: "Livraisons de biens et prestations de services" };
  if (invoice.operationType && operations[invoice.operationType]) details.push({ label: "Nature des opérations", value: operations[invoice.operationType], emphasis: false });
  if (invoice.deliveryAddress) details.push({ label: "Adresse de livraison", value: invoice.deliveryAddress, emphasis: false });
  if (invoice.billingPeriodStart || invoice.billingPeriodEnd) {
    details.push({
      label: invoice.advancePaymentDate && formatInvoiceDate(invoice.billingPeriodEnd) > formatInvoiceDate(invoice.issueDate) ? "Période prévue" : "Période",
      value: formatInvoiceDate(invoice.billingPeriodStart) + " – " + formatInvoiceDate(invoice.billingPeriodEnd),
      emphasis: false,
    });
  }
  return details;
}

/** F + today's local calendar date + the first word of the client's company. */
export function formatInvoiceNumber(companyName: string, date: Date = new Date()): string {
  const firstWord = companyName.trim().split(/\s+/)[0] || "CLIENT";
  const company = firstWord
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "") || "CLIENT";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `F${year}${month}${day}-${company}`;
}
