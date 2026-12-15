"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { Contract } from "@prisma/client";
import { updateContractAction } from "@/actions/contract.actions";
import Link from "next/link";
import { PaymentMethodSelect, PurchaseOrderSelect, purchaseOrderValue } from "@/components/invoices/invoice-term-fields";
import { FREQUENCIES, readRecurringTerms } from "@/lib/contract-billing";
import { dateKey, frenchDate } from "@/lib/invoice-compliance";
import { prepareInstallmentAction, previewInstallmentAction, reviewHistoricalInstallmentAction } from "@/actions/contract-billing.actions";
import { formatCurrency } from "@/lib/financial";

export function ContractInvoiceTerms({ contract, issuers }: { contract: Contract; issuers: { id: string; legalName: string }[] }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [issuerId, setIssuerId] = useState(contract.issuerId ?? "");
  const [basis, setBasis] = useState(contract.latePenaltyBasis ?? "");
  const [rate, setRate] = useState(contract.latePenaltyRate?.toString() ?? "");
  const savedRecurring = readRecurringTerms(contract.recurringInvoiceTerms);
  const [recurringEnabled, setRecurringEnabled] = useState(Boolean(savedRecurring));
  const [frequency, setFrequency] = useState(savedRecurring?.frequency ?? "Monthly");
  const [billingMode, setBillingMode] = useState(savedRecurring?.billingMode ?? "Completed");
  const [slots, setSlots] = useState((savedRecurring?.installments ?? [{ offsetDays: 0, amount: contract.amount }])
    .map((slot, index) => ({ id: String(index), ...slot })));
  const [periodDay, setPeriodDay] = useState(frenchDate());
  const [plan, setPlan] = useState<Extract<Awaited<ReturnType<typeof previewInstallmentAction>>, { success: true }>["plan"] | null>(null);
  const needsReview = issuerId !== (contract.issuerId ?? "") || basis !== (contract.latePenaltyBasis ?? "") ||
    (rate === "" ? null : Number(rate)) !== contract.latePenaltyRate;
  const lastReview = contract.issuerApproval && (JSON.parse(contract.issuerApproval) as { evidence: string }[]).at(-1);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (field: string) => String(form.get(field) ?? "").trim() || null;
    const number = (field: string) => text(field) === null ? null : Number(text(field));
    setSaving(true);
    try {
      const result = await updateContractAction(contract.id, {
        issuerId: text("issuerId"), vatTreatment: text("vatTreatment"), invoiceTaxRate: number("invoiceTaxRate"),
        paymentTerms: number("paymentTerms"), purchaseOrder: text("purchaseOrder"),
        purchaseOrderRequired: purchaseOrderValue(form.get("purchaseOrderRequired")), paymentMethod: text("paymentMethod"),
        earlyDiscount: text("earlyDiscount"), latePenaltyRate: number("latePenaltyRate"),
        latePenaltyBasis: text("latePenaltyBasis"), reviewConfirmed: form.has("reviewConfirmed"), reviewEvidence: text("reviewEvidence"),
        recurringInvoiceTerms: recurringEnabled ? {
          frequency, effectiveFrom: text("effectiveFrom"), amount: number("recurringAmount"),
          periodDays: frequency === "Custom" ? number("periodDays") : undefined, billingMode,
          installments: slots.map(({ id }) => ({
            offsetDays: number(`offset-${id}`),
            ...(form.has(`clamp-${id}`) && { clampToPeriodEnd: true }),
            ...(text(`basis-${id}`) === "percentage" ? { percentage: number(`value-${id}`) } : { amount: number(`value-${id}`) }),
          })),
          allowPaymentRequests: form.has("allowPaymentRequests"), allowAdditionalCharges: form.has("allowAdditionalCharges"),
          requireServiceApproval: form.has("requireServiceApproval"), contractEvidence: text("contractEvidence"),
          advanceEligibilityEvidence: text("advanceEligibilityEvidence") ?? undefined,
        } : null,
      });
      setMessage(result.success ? "Contract invoice terms saved." : result.error ?? "Unable to save terms.");
      if (result.success) router.refresh();
    } finally { setSaving(false); }
  }
  async function loadPlan() {
    const result = await previewInstallmentAction(contract.id, periodDay);
    setPlan(result.success ? result.plan : null);
    setMessage(result.success ? "" : result.error);
  }
  async function prepare(slot: number) {
    if (!window.confirm("Prepare the selected installment draft from the reviewed contract terms?")) return;
    const result = await prepareInstallmentAction({ contractId: contract.id, periodDay, slot, confirmed: true });
    if (result.success) router.push(`/invoices/${result.invoiceId}`);
    else setMessage(result.error);
  }
  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!window.confirm("Save this allocation based on the original invoice and its supporting evidence?")) return;
    const form = new FormData(event.currentTarget);
    const result = await reviewHistoricalInstallmentAction({
      invoiceId: form.get("invoiceId"), periodDay, slot: Number(form.get("slot")) || null,
      amount: Number(form.get("amount")), evidence: form.get("evidence"),
    }, true);
    if (result.success) await loadPlan();
    else setMessage(result.error);
  }
  return <section className="bf-card p-5 space-y-4" id="invoice-terms">
    <h2 className="bf-section-title">Contract invoice terms</h2>
    {!issuers.length && <Link className="bf-link" href="/settings#legacy-issuer">Configure a legal issuer</Link>}
    {contract.fileUrl && <a className="bf-link" href={contract.fileUrl} target="_blank" rel="noreferrer">Review the filed contract PDF</a>}
    {lastReview && <details className="text-sm">
      <summary className="cursor-pointer">Most recent recorded approval</summary>
      <p className="mt-1 whitespace-pre-wrap break-words">{lastReview.evidence}</p>
    </details>}
    <form onSubmit={submit} className="grid gap-3 md:grid-cols-3">
      <label className="bf-field">Legal issuer
        <select className="bf-select" name="issuerId" value={issuerId} onChange={(event) => setIssuerId(event.target.value)}>
          <option value="">To confirm</option>{issuers.map(({ id, legalName }) => <option value={id} key={id}>{legalName}</option>)}
        </select>
      </label>
      <label className="bf-field">VAT treatment
        <select className="bf-select" name="vatTreatment" defaultValue={contract.vatTreatment ?? ""}>
          <option value="">To confirm</option><option value="Franchise">French franchise en base</option><option value="Standard">Standard VAT</option>
          <option value="ReverseCharge">Reverse charge</option><option value="Exempt">Other legal exemption</option>
        </select>
      </label>
      <label className="bf-field">VAT rate (%)<input className="bf-input" type="number" step="0.01" min="0" max="100" name="invoiceTaxRate" defaultValue={contract.invoiceTaxRate ?? ""} /></label>
      <label className="bf-field">Payment deadline (days)<input className="bf-input" type="number" min="0" step="1" name="paymentTerms" defaultValue={contract.paymentTerms} required /></label>
      <label className="bf-field">Payment method <PaymentMethodSelect value={contract.paymentMethod} inherit /></label>
      <label className="bf-field">Purchase order applicability <PurchaseOrderSelect value={contract.purchaseOrderRequired} inherit /></label>
      <label className="bf-field">Purchase order<input className="bf-input" name="purchaseOrder" defaultValue={contract.purchaseOrder ?? ""} /></label>
      <label className="bf-field">Early-payment terms<input className="bf-input" name="earlyDiscount" defaultValue={contract.earlyDiscount ?? ""} /></label>
      <label className="bf-field">Late-payment clause
        <select name="latePenaltyBasis" className="bf-select" value={basis} onChange={(event) => setBasis(event.target.value)}>
          <option value="">Issuer terms or statutory default</option>
          <option value="RequiresReview">Requires review</option>
          <option value="LegalInterest">Contract refers to the legal interest rate</option>
          <option value="Fixed">Verified contractual rate</option>
          <option value="StatutoryDefault">Verified statutory default (ECB + 10 points)</option>
        </select>
      </label>
      <label className="bf-field">Agreed annual late rate (%)<input className="bf-input" type="number" min="0" max="100" step="0.01" name="latePenaltyRate" value={rate} onChange={(event) => setRate(event.target.value)} /></label>
      <label className="md:col-span-3 flex items-center gap-2"><input type="checkbox" checked={recurringEnabled}
        onChange={(event) => setRecurringEnabled(event.target.checked)} />Use a contractual installment schedule</label>
      {recurringEnabled && <>
        <label className="bf-field">Invoice timing<select className="bf-select" value={billingMode}
          onChange={(event) => setBillingMode(event.target.value as typeof billingMode)}>
          <option value="Completed">After completed services</option><option value="RecurringAdvance">Eligible recurring services in advance</option>
        </select></label>
        <label className="bf-field">Frequency<select className="bf-select" value={frequency} onChange={(event) => setFrequency(event.target.value as typeof frequency)}>
          {FREQUENCIES.map((value) => <option key={value} value={value}>{value === "Yearly" ? "Annual" : value}</option>)}
        </select></label>
        <label className="bf-field">Billing schedule starts<input className="bf-input" name="effectiveFrom" type="date" required
          defaultValue={savedRecurring?.effectiveFrom ?? dateKey(contract.startDate)} /></label>
        <label className="bf-field">Amount per period excl. VAT ({contract.currency})<input className="bf-input" name="recurringAmount" type="number" min="0.01"
          step="0.01" required defaultValue={savedRecurring?.amount ?? contract.amount} /></label>
        {frequency === "Custom" && <label className="bf-field">Days per period<input className="bf-input" name="periodDays" type="number" min="1"
          max="366" required defaultValue={savedRecurring?.periodDays} /></label>}
        <div className="md:col-span-3 space-y-3">
          {slots.map(({ id, offsetDays, amount, percentage, clampToPeriodEnd }, index) => <div className="grid gap-3 md:grid-cols-5" key={id}>
            <label className="bf-field">Installment {index + 1} day offset<input className="bf-input" name={`offset-${id}`} type="number" min="0" max="365"
              defaultValue={offsetDays} required /></label>
            <label className="bf-field">Amount basis<select className="bf-select" name={`basis-${id}`} defaultValue={percentage == null ? "amount" : "percentage"}>
              <option value="amount">Fixed amount</option><option value="percentage">Percentage</option>
            </select></label>
            <label className="bf-field">Default value<input className="bf-input" name={`value-${id}`} type="number" min="0.01" step="any"
              defaultValue={amount ?? percentage} required /></label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name={`clamp-${id}`}
              defaultChecked={clampToPeriodEnd} />Use period end if offset is longer</label>
            <button type="button" className="bf-link self-end" disabled={slots.length === 1}
              onClick={() => setSlots((current) => current.filter((slot) => slot.id !== id))}>Remove installment</button>
          </div>)}
          <p className="text-sm text-slate-500">The first day is offset 0. For a monthly period, the 15th is offset 14.</p>
          <button type="button" className="bf-link" onClick={() => setSlots((current) => [...current, {
            id: crypto.randomUUID(), offsetDays: current.at(-1)!.offsetDays + 1, amount: 0,
          }])}>Add installment</button>
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="allowPaymentRequests" defaultChecked={savedRecurring?.allowPaymentRequests} />Allow contractual payment requests</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="requireServiceApproval" defaultChecked={savedRecurring?.requireServiceApproval} />Require written service validation</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="allowAdditionalCharges" defaultChecked={savedRecurring?.allowAdditionalCharges} />Allow approved supplementary charges</label>
        <label className="bf-field md:col-span-3">Signed schedule, payment request and approval terms
          <textarea className="bf-input" name="contractEvidence" required minLength={10} maxLength={2000}
            defaultValue={savedRecurring?.contractEvidence} /></label>
        {billingMode === "RecurringAdvance" && <label className="bf-field md:col-span-3">Advance invoicing legal and contractual basis
          <textarea className="bf-input" name="advanceEligibilityEvidence" required minLength={10} maxLength={2000}
            defaultValue={savedRecurring?.advanceEligibilityEvidence} /></label>}
      </>}
      <label className="bf-field md:col-span-3">Agreement and evidence for invoice term changes
        <input className="bf-input" name="reviewEvidence" maxLength={2000} required={needsReview} minLength={15} placeholder="Signed contract or addendum and the clause or page reviewed" />
      </label>
      <label className="md:col-span-3 flex items-start gap-2 text-sm"><input type="checkbox" name="reviewConfirmed" required={needsReview} />I reviewed the agreement and approve these invoice term changes.</label>
      <div className="md:col-span-3"><button className="bf-button-primary" disabled={saving}>Save contract terms</button></div>
    </form>
    {savedRecurring && <div className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="bf-field">Date in billing period<input className="bf-input" type="date" value={periodDay}
          onChange={(event) => { setPeriodDay(event.target.value); setPlan(null); }} /></label>
        <button type="button" className="bf-button-primary" onClick={loadPlan}>Preview installments</button>
      </div>
      {plan && <>
        <p>{plan.start} – {plan.end} · {formatCurrency(plan.remaining, contract.currency)} scheduled remaining</p>
        {plan.legacyToReview.length > 0 && <form onSubmit={review} className="grid gap-3 md:grid-cols-2">
          <label className="bf-field">Historical invoice to review<select name="invoiceId" className="bf-select" required>
            {plan.legacyToReview.map(({ id, invoiceNumber }) => <option key={id} value={id}>{invoiceNumber}</option>)}
          </select></label>
          <label className="bf-field">Verified installment<select name="slot" className="bf-select" required>
            <option value="0">All supplementary charges</option>
            {plan.installments.map(({ slot, date }) => <option key={slot} value={slot}>{date}</option>)}
          </select></label>
          <label className="bf-field">Verified contractual amount excl. VAT<input name="amount" className="bf-input" type="number" step="0.01" min="0" required /></label>
          <label className="bf-field">Evidence from the original invoice and agreement<input name="evidence" className="bf-input" minLength={15} required /></label>
          <button type="submit" className="bf-link justify-self-start">Confirm historical allocation</button>
        </form>}
        {plan.installments.map((slot) => <div key={slot.slot} className="flex flex-wrap items-center gap-3 text-sm">
          <span>{slot.date} · {formatCurrency(slot.amount, contract.currency)} scheduled · {formatCurrency(slot.remaining, contract.currency)} remaining</span>
          {slot.remaining > 0 && !plan.outsideContract && <button className="bf-link" type="button" onClick={() => prepare(slot.slot)}>Prepare draft</button>}
        </div>)}
      </>}
    </div>}
    <p role="status" className="text-sm">{message}</p>
  </section>;
}
