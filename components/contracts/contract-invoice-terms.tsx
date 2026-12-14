"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { Contract } from "@prisma/client";
import { updateContractAction } from "@/actions/contract.actions";
import Link from "next/link";
import { PaymentMethodSelect, PurchaseOrderSelect, purchaseOrderValue } from "@/components/invoices/invoice-term-fields";

export function ContractInvoiceTerms({ contract, issuers }: { contract: Contract; issuers: { id: string; legalName: string }[] }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [issuerId, setIssuerId] = useState(contract.issuerId ?? "");
  const [basis, setBasis] = useState(contract.latePenaltyBasis ?? "");
  const [rate, setRate] = useState(contract.latePenaltyRate?.toString() ?? "");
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
      });
      setMessage(result.success ? "Contract invoice terms saved." : result.error ?? "Unable to save terms.");
      if (result.success) router.refresh();
    } finally { setSaving(false); }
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
      <label className="bf-field md:col-span-3">Agreement and evidence for issuer or penalty changes
        <input className="bf-input" name="reviewEvidence" maxLength={2000} required={needsReview} minLength={15} placeholder="Signed contract or addendum and the clause or page reviewed" />
      </label>
      <label className="md:col-span-3 flex items-start gap-2 text-sm"><input type="checkbox" name="reviewConfirmed" required={needsReview} />I reviewed the agreement and approve the issuer or penalty change recorded here.</label>
      <div className="md:col-span-3"><button className="bf-button-primary" disabled={saving}>Save contract terms</button></div>
    </form>
    <p role="status" className="text-sm">{message}</p>
  </section>;
}
