"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { Contract } from "@prisma/client";
import { updateContractAction } from "@/actions/contract.actions";

export function ContractInvoiceTerms({ contract, issuers }: { contract: Contract; issuers: { id: string; legalName: string }[] }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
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
        earlyDiscount: text("earlyDiscount"), latePenaltyRate: number("latePenaltyRate"),
      });
      setMessage(result.success ? "Contract invoice terms saved." : result.error ?? "Unable to save terms.");
      if (result.success) router.refresh();
    } finally { setSaving(false); }
  }
  return <section className="bf-card p-5 space-y-4">
    <h2 className="bf-section-title">Contract invoice terms</h2>
    <form onSubmit={submit} className="grid gap-3 md:grid-cols-3">
      <label className="bf-field">Legal issuer
        <select className="bf-select" name="issuerId" defaultValue={contract.issuerId ?? ""}>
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
      <label className="bf-field">Purchase order<input className="bf-input" name="purchaseOrder" defaultValue={contract.purchaseOrder ?? ""} /></label>
      <label className="bf-field">Early-payment terms<input className="bf-input" name="earlyDiscount" defaultValue={contract.earlyDiscount ?? ""} /></label>
      <label className="bf-field">Agreed annual late rate (%)<input className="bf-input" type="number" min="0" max="100" step="0.01" name="latePenaltyRate" defaultValue={contract.latePenaltyRate ?? ""} /></label>
      <div className="md:col-span-3"><button className="bf-button-primary" disabled={saving}>Save contract terms</button></div>
    </form>
    <p role="status" className="text-sm">{message}</p>
  </section>;
}
