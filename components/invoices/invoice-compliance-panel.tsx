"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Invoice, InvoiceItem } from "@prisma/client";
import {
  approveInvoiceCorrectionAction, editInvoiceDraftAction, issueInvoiceCorrectionAction, previewCorrectionAction,
} from "@/actions/invoice-compliance.actions";
import { updateInvoiceStatusAction } from "@/actions/invoice.actions";
import { dateKey, frenchDate, resolveVatTreatment, type ComplianceFinding } from "@/lib/invoice-compliance";
import { formatCurrency, roundMoney } from "@/lib/financial";
import { addBillingDays, billingAmounts } from "@/lib/contract-billing";
import { createContractPaymentRequestAction, recordContractAdvanceAction } from "@/actions/contract-billing.actions";
import { PaymentMethodSelect, PurchaseOrderSelect, purchaseOrderValue } from "./invoice-term-fields";

type Preview = Extract<Awaited<ReturnType<typeof previewCorrectionAction>>, { success: true }>["preview"];
type History = {
  id: string; reason: string; createdAt: Date;
  original: { id: string; invoiceNumber: string };
  replacement: { id: string; invoiceNumber: string };
  creditNote: { id: string; invoiceNumber: string } | null;
};

function Findings({ findings }: { findings: ComplianceFinding[] }) {
  return findings.length ? (
    <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600 dark:text-slate-300">
      {findings.map(({ code, message, severity }, index) => <li key={code + index}>
        <strong>{severity === "Warning" ? "Warning" : severity === "Review" ? "Review required" : "Blocks issuance"}.</strong> {message}
      </li>)}
    </ul>
  ) : null;
}

export function DraftCompliancePanel({ invoice, issuers, findings, installment }: {
  invoice: Invoice & { items: InvoiceItem[] };
  issuers: { id: string; legalName: string }[];
  findings: ComplianceFinding[];
  installment?: { remaining: number; date: string; paymentTerms: number; allowRequest: boolean } | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [treatment, setTreatment] = useState(resolveVatTreatment(invoice.vatTreatment, invoice.vatNotice) ?? "");
  const [rows, setRows] = useState(invoice.items.map(({ id }) => id));
  const addRow = () => setRows((current) => [...current, crypto.randomUUID()]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || null;
    const items = rows.map((key) => ({
      description: text(key + "-description") ?? "",
      quantity: Number(form.get(key + "-quantity")),
      unitPrice: Number(form.get(key + "-price")),
      taxRate: Number(form.get(key + "-vat")),
      discount: Number(form.get(key + "-discount")),
      billingCategory: text(key + "-category"),
      performanceDate: text(key + "-performed"),
      approvalEvidence: text(key + "-evidence"),
    }));
    setBusy(true);
    try {
      const result = await editInvoiceDraftAction(invoice.id, {
        issuerId: text("issuerId"), issueDate: text("issueDate"), dueDate: text("dueDate"), vatTreatment: treatment || null,
        vatNotice: text("vatNotice"), notes: text("notes"), operationType: text("operationType"), deliveryAddress: text("deliveryAddress"),
        earlyDiscount: text("earlyDiscount"), latePenaltyRate: text("latePenaltyRate") === null ? null : Number(text("latePenaltyRate")),
        serviceDate: text("serviceDate"), advancePaymentDate: text("advancePaymentDate"),
        billingMode: text("billingMode"), installmentSlot: text("installmentSlot") ? Number(text("installmentSlot")) : null,
        installmentTreatment: text("installmentTreatment"), installmentEvidence: text("installmentEvidence"),
        serviceApprovalEvidence: text("serviceApprovalEvidence"), advanceInvoiceId: text("advanceInvoiceId"),
        billingPeriodStart: text("billingPeriodStart"), billingPeriodEnd: text("billingPeriodEnd"),
        purchaseOrder: text("purchaseOrder"), purchaseOrderRequired: purchaseOrderValue(form.get("purchaseOrderRequired")),
        paymentMethod: text("paymentMethod"),
        vatOnDebits: form.has("vatOnDebits"),
        ...(invoice.items.length || items.length ? { items } : {}),
      });
      setMessage(result.success ? "Draft saved and PDF regenerated." : result.error);
      if (result.success) router.refresh();
    } finally { setBusy(false); }
  }
  async function createRequest() {
    if (!window.confirm("Save a contractual payment request for the installment on this saved draft?")) return;
    setBusy(true);
    try {
      const result = await createContractPaymentRequestAction(invoice.id, true);
      setMessage(result.success ? "Payment request ready to download." : result.error);
      if (result.success) router.refresh();
    } finally { setBusy(false); }
  }
  const amounts = billingAmounts(invoice.items);
  const payable = (amount: number) => formatCurrency(amount, invoice.currency);
  async function issue() {
    if (!window.confirm("Issue this saved draft and allocate its permanent invoice number?")) return;
    setBusy(true);
    try {
      const result = await updateInvoiceStatusAction(invoice.id, "Issued", true);
      setMessage(result.success ? "Invoice issued." : result.error ?? "Unable to issue.");
      if (result.success) router.refresh();
    } finally { setBusy(false); }
  }
  const dates = [
    ["issueDate", "Proposed issue date", invoice.issueDate], ["dueDate", "Payment deadline", invoice.dueDate],
    ["serviceDate", "Service delivery date", invoice.serviceDate], ["advancePaymentDate", "Advance payment received on", invoice.advancePaymentDate],
    ["billingPeriodStart", "Service period starts", invoice.billingPeriodStart], ["billingPeriodEnd", "Service period ends", invoice.billingPeriodEnd],
  ] as const;
  return <section className="bf-card p-5 space-y-4">
    <div><h2 className="bf-section-title">Draft compliance</h2><p className="text-sm text-slate-500">Review details before assigning a final invoice number.</p></div>
    <Findings findings={findings} />
    <div className="flex flex-wrap gap-3 text-sm">
      <Link className="bf-link" href={`/clients/${invoice.clientId}`}>Client billing profile</Link>
      {invoice.contractId && <Link className="bf-link" href={`/contracts/${invoice.contractId}#invoice-terms`}>Contract issuer and terms</Link>}
      <Link className="bf-link" href="/settings#legal-issuers">Legal issuer settings</Link>
    </div>
    <form className="space-y-4" onSubmit={save}>
      <div className="grid gap-3 md:grid-cols-3">
        <label className="bf-field">Billing mode<select name="billingMode" className="bf-select" defaultValue={invoice.billingMode ?? "Completed"}>
          <option value="Completed">Completed services</option><option value="RecurringAdvance">Eligible recurring services in advance</option>
          <option value="AdvancePayment">Received advance</option>
        </select></label>
        {invoice.contractId && <>
          <label className="bf-field">Contractual installment number<input name="installmentSlot" className="bf-input" type="number" min="1" max="31"
            defaultValue={invoice.installmentSlot ?? ""} /></label>
          <label className="bf-field">Service approval and validation evidence<input name="serviceApprovalEvidence" className="bf-input"
            defaultValue={invoice.serviceApprovalEvidence ?? ""} /></label>
          <label className="bf-field">Installment change<select name="installmentTreatment" className="bf-select" defaultValue={invoice.installmentTreatment ?? ""}>
            <option value="">Scheduled amount</option><option value="Partial">Partial billing with balance remaining</option>
            <option value="Adjustment">Approved one-time adjustment</option>
          </select></label>
          <label className="bf-field">Client approval and justification<input name="installmentEvidence" className="bf-input"
            defaultValue={invoice.installmentEvidence ?? ""} /></label>
          <label className="bf-field">Paid advance invoice ID for final reconciliation<input name="advanceInvoiceId" className="bf-input"
            defaultValue={invoice.advanceInvoiceId ?? ""} /></label>
        </>}
        <label className="bf-field">Legal issuer
          <select className="bf-select" name="issuerId" defaultValue={invoice.issuerId ?? ""}>
            <option value="">To confirm</option>{issuers.map(({ id, legalName }) => <option value={id} key={id}>{legalName}</option>)}
          </select>
        </label>
        <label className="bf-field">VAT treatment
          <select className="bf-select" value={treatment} onChange={(event) => setTreatment(event.target.value)}>
            <option value="">To confirm</option><option value="Franchise">French franchise en base</option><option value="Standard">Standard VAT</option>
            <option value="ReverseCharge">Reverse charge</option><option value="Exempt">Other legal exemption</option>
          </select>
        </label>
        <label className="bf-field">VAT legal basis
          <input className="bf-input" name="vatNotice" maxLength={400} defaultValue={["exemption", "cibsExemption", "reverseCharge"].includes(invoice.vatNotice ?? "") ? "" : invoice.vatNotice ?? ""} />
        </label>
        {dates.map(([name, label, date]) => <label className="bf-field" key={name}>{label}
          <input className="bf-input" type="date" name={name} defaultValue={dateKey(date)} required={name === "issueDate" || name === "dueDate"} />
        </label>)}
        {installment && <div className="flex items-end">
          <button type="button" className="bf-link" onClick={(event) => {
            const form = event.currentTarget.form;
            const today = frenchDate();
            if (!form) return;
            (form.elements.namedItem("issueDate") as HTMLInputElement).value = today;
            (form.elements.namedItem("dueDate") as HTMLInputElement).value = addBillingDays(today, installment.paymentTerms);
          }}>Use today and recalculate deadline</button>
        </div>}
        <label className="bf-field">Operation
          <select name="operationType" className="bf-select" defaultValue={invoice.operationType ?? (invoice.contractId ? "Services" : "")}>
            <option value="">To confirm</option><option value="Services">Services</option><option value="Goods">Goods</option><option value="Mixed">Goods and services</option>
          </select>
        </label>
        <label className="bf-field">Payment method <PaymentMethodSelect value={invoice.paymentMethod} inherit /></label>
        <label className="bf-field">Purchase order applicability <PurchaseOrderSelect value={invoice.purchaseOrderRequired} inherit /></label>
        <label className="bf-field">Purchase order number<input name="purchaseOrder" className="bf-input" defaultValue={invoice.purchaseOrder ?? ""} /></label>
        <label className="bf-field">Separate delivery address<input name="deliveryAddress" className="bf-input" defaultValue={invoice.deliveryAddress ?? ""} /></label>
        <label className="bf-field">Early-payment terms<input name="earlyDiscount" className="bf-input" defaultValue={invoice.earlyDiscount ?? ""} placeholder="Issuer or contract terms" /></label>
        <label className="bf-field">Agreed late rate (%)<input type="number" min="0" max="100" step="0.01" name="latePenaltyRate" className="bf-input" defaultValue={invoice.latePenaltyRate ?? ""} placeholder="Issuer or contract terms" /></label>
        <label className="flex items-center gap-2"><input type="checkbox" name="vatOnDebits" defaultChecked={invoice.vatOnDebits ?? false} />VAT on debits</label>
      </div>
      <div className="space-y-2">
        <h3 className="font-semibold">Line items</h3>
        {rows.map((id) => {
          const item = invoice.items.find((line) => line.id === id);
          return <div key={id} className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-3 xl:grid-cols-6">
            <label className="bf-field sm:col-span-2">Description<input className="bf-input" name={id + "-description"} defaultValue={item?.description ?? ""} /></label>
            <label className="bf-field">Charge category<select name={id + "-category"} className="bf-select" defaultValue={item?.billingCategory ?? ""}>
              <option value="">Unclassified</option><option value="Installment">Contractual installment</option>
              <option value="AdditionalService">Additional service</option><option value="SoftwareReimbursement">Software reimbursement</option>
              <option value="ExpenseReimbursement">Expense reimbursement</option><option value="OtherCharge">Other approved charge</option>
            </select></label>
            <label className="bf-field">Service or expense date<input type="date" name={id + "-performed"} className="bf-input" defaultValue={dateKey(item?.performanceDate)} /></label>
            <label className="bf-field sm:col-span-2">Client approval and evidence<input name={id + "-evidence"} className="bf-input" defaultValue={item?.approvalEvidence ?? ""} /></label>
            {([["quantity", "Quantity", 1], ["price", "Unit price excl. VAT", 0], ["discount", "Discount excl. VAT", 0], ["vat", "VAT (%)", 0]] as const).map(([field, label, fallback]) => (
              <label className="bf-field" key={field}>{label}<input className="bf-input" type="number" min="0" step="any" name={id + "-" + field} disabled={field === "vat" && treatment !== "Standard"}
                defaultValue={(field === "price" ? item?.unitPrice : field === "vat" ? item?.taxRate : item?.[field]) ?? fallback} /></label>
            ))}
            <button type="button" className="bf-link" onClick={() => setRows((current) => current.filter((key) => key !== id))}>Remove line</button>
          </div>;
        })}
        <button type="button" className="bf-link" onClick={addRow}>Add line</button>
      </div>
      <dl className="flex flex-wrap gap-4 text-sm">
        <div><dt>Contractual subtotal</dt><dd>{payable(amounts.installment)}</dd></div>
        <div><dt>Additional charges</dt><dd>{payable(amounts.supplementary)}</dd></div>
        <div><dt>Discounts</dt><dd>{payable(roundMoney(invoice.items.reduce((sum, item) => sum + item.discount, 0)))}</dd></div>
        <div><dt>VAT</dt><dd>{payable(invoice.taxAmount)}</dd></div>
        <div><dt>Total payable</dt><dd>{payable(invoice.total)}</dd></div>
        {installment && <div><dt>Scheduled remaining before this draft</dt><dd>{payable(installment.remaining)} · {installment.date}</dd></div>}
      </dl>
      <label className="bf-field block">Notes<textarea className="block w-full border p-3 text-sm" name="notes" rows={3} maxLength={5000} defaultValue={invoice.notes ?? ""} /></label>
      <div className="flex flex-wrap gap-3">
        <button className="bf-button-primary" disabled={busy}>Save draft and regenerate PDF</button>
        <button type="button" className="bf-link" disabled={busy || findings.some(({ severity }) => severity !== "Warning")} onClick={issue}>Issue saved draft</button>
        {installment?.allowRequest && <button type="button" className="bf-link" disabled={busy} onClick={createRequest}>Create payment request</button>}
      </div>
    </form>
    <p role="status" className="text-sm">{message}</p>
  </section>;
}

export function PaymentRequestPanel({ request, active }: {
  request: { id: string; reference: string; receiptDate: Date | null; total: number; currency: string }; active: boolean;
}) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function record(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!window.confirm("Confirm that the full requested amount was actually received and matches this evidence.")) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await recordContractAdvanceAction(request.id, {
        receivedOn: form.get("receivedOn"), amount: request.total, reference: form.get("reference"), evidence: form.get("evidence"),
      }, true);
      setMessage(result.success ? "Advance recorded. Review the draft before issuing." : result.error);
      if (result.success) router.refresh();
    } finally { setBusy(false); }
  }
  return <section className="bf-card p-5 space-y-3">
    <h2 className="bf-section-title">Contractual payment request</h2>
    <a className="bf-link" href={`/api/payment-requests/${request.id}`} target="_blank" rel="noreferrer">Download {request.reference}</a>
    <p>{formatCurrency(request.total, request.currency)}{request.receiptDate && ` · Received ${dateKey(request.receiptDate)}`}</p>
    {active && !request.receiptDate && <form className="grid gap-3 sm:grid-cols-3" onSubmit={record}>
      <label className="bf-field">Actual receipt date<input className="bf-input" type="date" name="receivedOn" required /></label>
      <label className="bf-field">Bank or payment reference<input className="bf-input" name="reference" required maxLength={160} /></label>
      <label className="bf-field">Receipt evidence<input className="bf-input" name="evidence" required minLength={10} maxLength={2000} /></label>
      <button className="bf-button-primary justify-self-start" disabled={busy}>Record received advance</button>
    </form>}
    <p role="status">{message}</p>
  </section>;
}

export function InvoiceCorrectionPanel({ invoiceId, drafts, history, canCorrect }: {
  invoiceId: string; drafts: { id: string; invoiceNumber: string }[]; history: History[]; canCorrect: boolean;
}) {
  const router = useRouter();
  const [draftId, setDraftId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [approval, setApproval] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await task(); } finally { setBusy(false); }
  }
  return <section className="bf-card p-5 space-y-4">
    <h2 className="bf-section-title">Invoice corrections</h2>
    {history.map((entry) => <div key={entry.id} className="rounded border border-border p-3 text-sm">
      <p>{dateKey(entry.createdAt)} · {entry.reason}</p>
      <div className="flex flex-wrap gap-3">
        {[entry.original, entry.creditNote, entry.replacement].map((record) => record && <Link className="bf-link" key={record.id} href={`/invoices/${record.id}`}>{record.invoiceNumber}</Link>)}
      </div>
    </div>)}
    {canCorrect && <>
      <p className="text-sm text-slate-500">Select a prepared draft for the same sale. Review the original PDF, issuer, VAT and recorded payments before approving.</p>
      <div className="flex flex-wrap gap-3">
        <select className="bf-select max-w-sm" aria-label="Correction draft" value={draftId} onChange={(event) => { setDraftId(event.target.value); setPreview(null); setApproval(""); setConfirmed(false); }}>
          <option value="">Select a correction draft</option>{drafts.map(({ id, invoiceNumber }) => <option key={id} value={id}>{invoiceNumber}</option>)}
        </select>
        <button type="button" className="bf-button-primary" disabled={busy || !draftId} onClick={() => run(async () => {
          const result = await previewCorrectionAction(invoiceId, draftId);
          if (result.success) { setPreview(result.preview); setConfirmed(false); setApproval(""); }
          else setMessage(result.error);
        })}>Preview correction</button>
      </div>
      {preview && <div className="space-y-3 rounded border border-border p-4 text-sm">
        <p>{preview.method === "CreditNoteAndReplacement" ? "Full credit note and linked replacement" : "Annul and replace unpaid invoice"}</p>
        <p>Original {preview.originalNumber} · Issuer {preview.issuer} · Correction date {preview.proposedIssueDate}</p>
        <p>Total {formatCurrency(preview.total, preview.currency)} · VAT {formatCurrency(preview.vat, preview.currency)} · Received {formatCurrency(preview.paid, preview.currency)} · Outstanding {formatCurrency(preview.outstanding, preview.currency)}</p>
        {preview.originalPdf && <a className="bf-link" href={preview.originalPdf} target="_blank" rel="noreferrer">Review original PDF</a>}
        {!preview.issuerConfirmedByOriginal && <p>Original issuer is unassigned. Verify it from the historical invoice and contract evidence before approval.</p>}
        <Findings findings={preview.findings} />
        <label className="bf-field block">Reason for correction<input className="bf-input" value={reason} onChange={(event) => { setReason(event.target.value); setApproval(""); }} /></label>
        <label className="flex gap-2"><input type="checkbox" checked={confirmed} onChange={(event) => { setConfirmed(event.target.checked); setApproval(""); }} />I verified the original issuer, document, tax treatment and payments and approve this accounting treatment.</label>
        <button type="button" className="bf-button-primary" disabled={busy || !confirmed || Boolean(approval)} onClick={() => run(async () => {
          const result = await approveInvoiceCorrectionAction(invoiceId, draftId, reason, confirmed);
          if (result.success) setApproval(result.id);
          else setMessage(result.error);
        })}>Approve accounting treatment</button>
        {approval && <div className="space-y-2">
          <p>Approval reference <code>{approval}</code></p>
          <button type="button" className="bf-button-primary" disabled={busy} onClick={() => run(async () => {
            if (!window.confirm("Issue the approved correction documents?")) return;
            const result = await issueInvoiceCorrectionAction(approval);
            if (result.success) router.push(`/invoices/${result.replacementId}`);
            else setMessage(result.error);
          })}>Issue approved correction</button>
        </div>}
      </div>}
    </>}
    <p role="status" className="text-sm">{message}</p>
  </section>;
}
