import { applicationBillingPreferences, readPreferences } from "@/lib/billing-preferences";
import { addBillingDays } from "@/lib/contract-billing";
import { formatCurrency } from "@/lib/financial";
import { dateKey, frenchDate } from "@/lib/invoice-compliance";
import { applicationSettings } from "./invoice-configuration.service";
import type { Prisma } from "@prisma/client";
import { InvoiceService } from "./invoice.service";

type MessageDetails = { invoiceNumber: string; total: number; currency: string; dueDate: Date; senderName: string };

function render(template: string, values: Record<string, string>) {
  return template.replace(/\{(number|amount|dueDate|sender)\}/g, (_match, field: string) => values[field]);
}

export async function invoiceMessage(invoice: MessageDetails, kind: "invoice" | "reminder", tx?: Prisma.TransactionClient) {
  const { billingPreferences } = await applicationSettings(tx);
  const settings = readPreferences(applicationBillingPreferences, billingPreferences);
  const values = { number: invoice.invoiceNumber, amount: formatCurrency(invoice.total, invoice.currency),
    dueDate: dateKey(invoice.dueDate), sender: invoice.senderName };
  const invoiceBody = "Bonjour,\n\nVeuillez trouver ci-joint la facture {number} d’un montant de {amount}.\n\nCordialement,\n{sender}";
  const reminderBody = "Bonjour,\n\nLe solde de la facture {number}, dont l’échéance est le {dueDate}, s’élève à {amount}.\n\nCordialement,\n{sender}";
  const subject = kind === "invoice" ? settings.invoiceEmailSubject || "Facture {number}" : settings.reminderSubject || "Rappel facture {number}";
  const text = kind === "invoice" ? settings.invoiceEmailBody || invoiceBody : settings.reminderBody || reminderBody;
  const today = frenchDate();
  const eligible = today <= values.dueDate
    ? settings.reminderDaysBeforeDue != null && today >= addBillingDays(values.dueDate, -settings.reminderDaysBeforeDue)
    : settings.reminderDaysAfterDue != null && today >= addBillingDays(values.dueDate, settings.reminderDaysAfterDue);
  return { subject: render(subject, values).replace(/[\r\n]/g, " "), text: render(text, values), eligible };
}

export async function previewInvoiceReminder(invoiceId: string) {
  const invoice = await InvoiceService.getInvoiceById(invoiceId);
  if (!invoice?.issuedAt || invoice.isArchived || !invoice.remainingBalance ||
      ["Cancelled", "Superseded", "Draft"].includes(invoice.status) || invoice.kind === "CreditNote") return null;
  const snapshot = invoice.legalSnapshot && JSON.parse(invoice.legalSnapshot) as {
    pdf: { client: { email?: string }; company: { legalName?: string } };
  };
  if (!snapshot || !snapshot.pdf.client.email) return null;
  const message = await invoiceMessage({ ...invoice, total: invoice.remainingBalance, senderName: snapshot.pdf.company.legalName ?? "" }, "reminder");
  return { ...message, recipient: snapshot.pdf.client.email, balance: invoice.remainingBalance, currency: invoice.currency };
}
