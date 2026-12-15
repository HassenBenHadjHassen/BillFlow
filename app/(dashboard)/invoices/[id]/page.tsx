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

  const draft = invoice.status === "Draft" && !invoice.issuedAt && !invoice.isArchived && !invoice.payments.length;
  const canCorrect = !invoice.isArchived && !["Draft", "Cancelled", "Superseded"].includes(invoice.status) && invoice.kind !== "CreditNote";
  const [availableContracts, issuers, findings, history, candidates, request, plan] = await Promise.all([
    draft ? ContractService.getContracts(invoice.clientId) : [],
    draft ? db.invoiceIssuer.findMany({ select: { id: true, legalName: true }, orderBy: { legalName: "asc" } }) : [],
    draft ? InvoiceService.draftFindings(id) : [],
    draft ? [] : InvoiceCorrectionService.history(id),
    canCorrect ? db.invoice.findMany({
      where: { status: "Draft", issuedAt: null, isArchived: false, clientId: invoice.clientId, contractId: invoice.contractId, currency: invoice.currency, total: invoice.total },
      select: { id: true, invoiceNumber: true }, orderBy: { createdAt: "desc" },
    }) : [],
    db.contractPaymentRequest.findUnique({ where: { invoiceId: id } }),
    draft && invoice.contractId && invoice.installmentSlot && invoice.billingPeriodStart
      ? getInstallmentPlan(invoice.contractId, dateKey(invoice.billingPeriodStart)).catch(() => null) : null,
  ]);
  const slot = plan?.installments.find(({ slot }) => slot === invoice.installmentSlot);
  const installment = slot && plan ? { date: slot.date, remaining: slot.remaining, paymentTerms: plan.paymentTerms,
    allowRequest: plan.terms.allowPaymentRequests && !request && slot.remaining > 0 } : null;
  const requestInfo = request ? { ...(request.snapshot as unknown as InvoicePdfData).invoice,
    id: request.id, reference: request.reference, receiptDate: request.receiptDate } : null;
  const snapshot = invoice.legalSnapshot ? (JSON.parse(invoice.legalSnapshot) as { pdf?: InvoicePdfData }).pdf : null;
  const view = snapshot ? { ...invoice, client: { ...invoice.client, ...snapshot.client } } : invoice;
  return <div className="bf-page">
    <InvoiceDetailClient invoice={view} availableContracts={availableContracts} />
    {draft && <DraftCompliancePanel key={invoice.updatedAt.toISOString()} invoice={invoice} issuers={issuers} findings={findings} installment={installment} />}
    {requestInfo && <PaymentRequestPanel request={requestInfo} active={draft} />}
    {(canCorrect || history.length > 0) && <InvoiceCorrectionPanel invoiceId={id} drafts={candidates} history={history} canCorrect={canCorrect} />}
  </div>;
}
