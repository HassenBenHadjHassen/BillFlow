import { notFound } from "next/navigation";
import { InvoiceService } from "@/services/invoice.service";
import { ContractService } from "@/services/contract.service";
import { InvoiceDetailClient } from "@/components/invoices/invoice-detail-client";
import { DraftCompliancePanel, InvoiceCorrectionPanel, PaymentRequestPanel } from "@/components/invoices/invoice-compliance-panel";
import { requireAuth } from "@/lib/auth";
import db from "@/lib/db";
import { InvoiceCorrectionService } from "@/services/invoice-correction.service";
import type { InvoicePdfData } from "@/services/pdf.service";
import { getInstallmentPlan } from "@/services/contract-billing.service";
import { dateKey } from "@/lib/invoice-compliance";
import { previewInvoiceReminder } from "@/services/invoice-notification.service";
import { advanceReconciliation, paymentRequestSummary, requestReceipts } from "@/services/payment-request.service";
import { isDraft } from "@/services/invoice-record";

export const dynamic = "force-dynamic";

export default async function InvoiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  await requireAuth();
  const invoice = await InvoiceService.getInvoiceById(id);

  if (!invoice) {
    notFound();
  }

  const draft = isDraft({ ...invoice, _count: { payments: invoice.payments.length } }) && !invoice.isArchived;
  const canCorrect = !invoice.isArchived && !["Draft", "Cancelled", "Superseded"].includes(invoice.status) && invoice.kind !== "CreditNote";
  const [availableContracts, issuers, preview, history, candidates, requests, plan, reminder] = await Promise.all([
    draft ? ContractService.getContracts(invoice.clientId) : [],
    draft ? db.invoiceIssuer.findMany({ where: { isArchived: false }, select: { id: true, legalName: true }, orderBy: { legalName: "asc" } }) : [],
    draft ? InvoiceService.previewDraft(id) : null,
    draft ? [] : InvoiceCorrectionService.history(id),
    canCorrect ? db.invoice.findMany({
      where: { status: "Draft", issuedAt: null, isArchived: false, clientId: invoice.clientId, contractId: invoice.contractId, currency: invoice.currency, total: invoice.total },
      select: { id: true, invoiceNumber: true }, orderBy: { createdAt: "desc" },
    }) : [],
    db.contractPaymentRequest.findMany({ where: { invoiceId: id }, include: { receipts: requestReceipts },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }] }),
    draft && invoice.contractId && invoice.installmentSlot && invoice.billingPeriodStart
      ? getInstallmentPlan(invoice.contractId, dateKey(invoice.billingPeriodStart)).catch(() => null) : null,
    draft ? null : previewInvoiceReminder(id),
  ]);
  const slot = plan?.installments.find(({ slot }) => slot === invoice.installmentSlot);
  const installment = slot && plan ? { date: slot.date, remaining: slot.remaining, paymentTerms: plan.paymentTerms,
    allowRequest: plan.terms.allowPaymentRequests && !plan.requests.some((request) =>
      request.status !== "Cancelled" && request.installmentKey.endsWith(`:${slot.slot}`)) && slot.remaining > 0 } : null;
  const snapshot = invoice.legalSnapshot ? (JSON.parse(invoice.legalSnapshot) as { pdf?: InvoicePdfData }).pdf : null;
  const view = snapshot ? { ...invoice, client: { ...invoice.client, ...snapshot.client } } : invoice;
  return <div className="bf-page">
    <InvoiceDetailClient invoice={view} availableContracts={availableContracts} review={preview &&
      <DraftCompliancePanel key={invoice.updatedAt.toISOString()} invoice={invoice} issuers={issuers}
        findings={preview.findings} nextInvoiceNumber={preview.nextInvoiceNumber} installment={installment} />} />
    {requests.map((record) => {
      const request = paymentRequestSummary(record);
      return <PaymentRequestPanel key={`${request.id}:${request.status}:${request.amountReceived}`} request={request}
        receipts={record.receipts} active={draft} canCancel={!invoice.isArchived && !invoice.payments.length}
        reconciliation={draft && request.amountReceived > 0 ? advanceReconciliation(request) : null} />;
    })}
    {reminder && <details className="bf-card p-5">
      <summary className="cursor-pointer font-semibold">{reminder.eligible ? "Payment reminder due" : "Preview payment reminder"}</summary>
      <div className="space-y-2 pt-3 text-sm">
        <p>{reminder.recipient}</p><p className="font-medium">{reminder.subject}</p>
        <p className="whitespace-pre-wrap">{reminder.text}</p>
      </div>
    </details>}
    {(canCorrect || history.length > 0) && <InvoiceCorrectionPanel invoiceId={id} drafts={candidates} history={history} canCorrect={canCorrect} />}
  </div>;
}
