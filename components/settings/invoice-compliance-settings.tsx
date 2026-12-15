"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { InvoiceIssuer, InvoicePenaltyPeriod } from "@prisma/client";
import { approveCutoverAction, saveIssuerAction, savePenaltyPeriodAction, setDefaultIssuerAction } from "@/actions/invoice-compliance.actions";
import { dateKey, isFrench, VAT_TREATMENTS, verifiedPenaltyPeriods } from "@/lib/invoice-compliance";
import { PaymentMethodSelect } from "@/components/invoices/invoice-term-fields";
import { BillingPreferences } from "./billing-preferences";
import { archiveIssuerAction } from "@/actions/settings.actions";
import { getInvoiceLogo } from "@/lib/invoice";

async function issuerLogo(file: File) {
  if (file.size > 1_000_000 || !["image/png", "image/jpeg"].includes(file.type)) return null;
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  return getInvoiceLogo(data) ?? null;
}

const textFields = {
  legalName: "Legal name", legalForm: "Legal form (EI for an entrepreneur individuel)", companyName: "Commercial name",
  country: "Country", address: "Street address", postalCode: "Postal code", city: "City", billingAddress: "Separate billing address",
  siren: "SIREN", siret: "SIRET", vatNumber: "VAT number", registration: "Company registration details", shareCapital: "Share capital",
  email: "Billing email", phone: "Phone", bankName: "Bank", iban: "IBAN", bic: "BIC", earlyDiscount: "Early-payment terms (néant if none)",
  sequencePrefix: "Unique invoice series prefix",
} as const;

export function InvoiceComplianceSettings({ issuers, periods, defaultIssuerId }: { issuers: InvoiceIssuer[]; periods: InvoicePenaltyPeriod[]; defaultIssuerId: string | null }) {
  const router = useRouter();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const issuer = issuers.find(({ id }) => id === selected);
  async function submit(event: FormEvent<HTMLFormElement>, run: (values: FormData) => Promise<{ success: boolean; error?: string; id?: string }>, message: string) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await run(values);
      setFeedback(result.success ? message : result.error ?? "Unable to save.");
      if (result.success) {
        if (result.id) setSelected(result.id);
        router.refresh();
      }
    } finally { setBusy(false); }
  }
  return (
    <section className="bf-card p-6 space-y-5" id="legal-issuers">
      <div>
        <h2 className="bf-section-title">Legal issuers and payment rates</h2>
        <p className="text-sm text-slate-500">Each issuer has its own legal details, bank details and numbering sequence.</p>
      </div>
      <label className="bf-field">Issuer
        <select className="bf-select" value={selected} onChange={(event) => { setSelected(event.target.value); setFeedback(""); }}>
          <option value="">Add an issuer</option>
          {issuers.map(({ id, legalName }) => <option key={id} value={id}>{legalName}{id === defaultIssuerId ? " (French default)" : ""}</option>)}
        </select>
      </label>
      <form key={selected} className="space-y-4" onSubmit={(event) => submit(event, async (values) => {
        const file = values.get("logoFile");
        const removeLogo = values.has("removeLogo");
        const newLogo = file instanceof File && file.size > 0;
        const logo = newLogo ? await issuerLogo(file).catch(() => null) : null;
        if (newLogo && !logo) return { success: false, error: "Choose a PNG or JPEG up to 1 MB." };
        values.delete("logoFile");
        values.delete("removeLogo");
        return saveIssuerAction(issuer?.id ?? null, {
          ...Object.fromEntries(values), businessSize: values.get("businessSize") || null, paymentMethod: values.get("paymentMethod") || null,
          defaultVatTreatment: values.get("defaultVatTreatment") || null, defaultCurrency: values.get("defaultCurrency") || null,
          latePenaltyRate: values.get("latePenaltyRate") ? Number(values.get("latePenaltyRate")) : null,
          ...(newLogo || removeLogo ? { logo } : {}),
        });
      }, "Issuer profile saved.")}>
        <div className="grid gap-3 md:grid-cols-3">
          {Object.entries(textFields).map(([field, label]) => {
            const name = field as keyof typeof textFields;
            return <label className="bf-field" key={name}>{label}
              <input className="bf-input" name={name} defaultValue={issuer?.[name] ?? (name === "country" ? "France" : "")}
                required={["legalName", "legalForm", "country", "sequencePrefix"].includes(name)} />
            </label>;
          })}
          <label className="bf-field">Business size
            <select className="bf-select" name="businessSize" defaultValue={issuer?.businessSize ?? ""}>
              <option value="">To confirm</option>
              <option value="Micro">Micro-enterprise</option>
              <option value="SME">Small or medium enterprise</option>
              <option value="ETI">Mid-sized enterprise</option>
              <option value="Large">Large enterprise</option>
            </select>
          </label>
          <label className="bf-field">Agreed annual late rate (%)
            <input className="bf-input" name="latePenaltyRate" type="number" step="0.01" min="0" max="100" defaultValue={issuer?.latePenaltyRate ?? ""} placeholder="ECB + 10 points when blank" />
          </label>
          <label className="bf-field">Default VAT regime
            <select className="bf-select" name="defaultVatTreatment" defaultValue={issuer?.defaultVatTreatment ?? ""}>
              <option value="">Not yet confirmed</option>
              {VAT_TREATMENTS.map((vat) => <option key={vat} value={vat}>{vat === "Franchise" ? "Franchise en base" : vat}</option>)}
            </select>
          </label>
          <label className="bf-field">Default currency<input className="bf-input" name="defaultCurrency" maxLength={3} defaultValue={issuer?.defaultCurrency ?? ""} placeholder="EUR" /></label>
          <label className="bf-field">Payment method <PaymentMethodSelect value={issuer?.paymentMethod} /></label>
          <label className="bf-field">Invoice logo<input type="file" name="logoFile" accept="image/png,image/jpeg" className="bf-input" /></label>
          {issuer?.logo && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="removeLogo" />Remove saved logo</label>}
        </div>
        <button className="bf-button-primary" disabled={busy}>Save issuer</button>
      </form>
      {issuer && isFrench(issuer.country) && <form onSubmit={(event) => submit(event, () => setDefaultIssuerAction(issuer.id === defaultIssuerId ? null : issuer.id), "Default issuer setting saved.")}>
        <button className="bf-link" disabled={busy}>{issuer.id === defaultIssuerId ? "Clear French default" : "Set as French default"}</button>
      </form>}
      {issuer && !issuer.cutoverApprovedAt && (
        <form key={issuer.id} className="space-y-3 border-t border-border pt-5" onSubmit={(event) => submit(event, (values) => approveCutoverAction(issuer.id, {
          lastNumber: Number(values.get("lastNumber")), lastIssueDate: values.get("lastIssueDate") || null,
          reason: values.get("reason"), confirmed: values.get("confirmed") === "on",
        }), "Numbering cutover approved.")}>
          <h3 className="font-semibold">Numbering cutover</h3>
          <div className="grid gap-3 md:grid-cols-3">
            <label className="bf-field">Last number in this series<input className="bf-input" type="number" min="0" name="lastNumber" defaultValue={0} required /></label>
            <label className="bf-field">Last historical issue date<input className="bf-input" type="date" name="lastIssueDate" /></label>
            <label className="bf-field">Register and series rationale<input className="bf-input" name="reason" minLength={15} required /></label>
          </div>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="confirmed" required />I reviewed the historical register and approved this issuer’s numbering cutover.</label>
          <button className="bf-button-primary" disabled={busy}>Approve cutover</button>
        </form>
      )}
      {issuer?.cutoverApprovedAt && <p className="text-sm">Approved series {issuer.sequencePrefix}. Last allocated number {issuer.sequenceNumber}.</p>}
      {issuer && <BillingPreferences key={issuer.id} level="issuer" recordId={issuer.id} saved={issuer.billingPreferences} />}
      {issuer && <details className="text-sm">
        <summary className="cursor-pointer">Archive issuer</summary>
        <form className="space-y-3 pt-3" onSubmit={(event) => submit(event, async (values) => {
          if (!window.confirm(`Archive ${issuer.legalName} for future billing?`)) return { success: false, error: "Archive cancelled." };
          const result = await archiveIssuerAction(issuer.id, String(values.get("reason")));
          if (result.success) setSelected("");
          return result;
        }, "Issuer archived.")}>
          <label className="bf-field">Reason for archiving<input name="reason" className="bf-input" required minLength={15} /></label>
          <button className="bf-button-primary" disabled={busy}>Archive issuer</button>
        </form>
      </details>}
      <form id="tax-and-compliance" className="space-y-3 border-t border-border pt-5" onSubmit={(event) => submit(event, (values) => savePenaltyPeriodAction({
        startsOn: values.get("startsOn"), ecbRate: Number(values.get("ecbRate")), legalRate: Number(values.get("legalRate")), sourceUrl: values.get("sourceUrl"),
      }), "Verified rate period added.")}>
        <h3 className="font-semibold">French payment rate periods</h3>
        <ul className="text-sm text-slate-500">
          {[...periods, ...verifiedPenaltyPeriods.filter((verified) => !periods.some((saved) => dateKey(saved.startsOn) === dateKey(verified.startsOn)))].map((period) => (
            <li key={dateKey(period.startsOn)}>{dateKey(period.startsOn)} · ECB {period.ecbRate}% · French legal rate {period.legalRate}%</li>
          ))}
        </ul>
        <div className="grid gap-3 md:grid-cols-4">
          <label className="bf-field">Semester starts<input className="bf-input" type="date" name="startsOn" required /></label>
          <label className="bf-field">ECB refinancing rate (%)<input className="bf-input" type="number" step="0.01" name="ecbRate" required /></label>
          <label className="bf-field">Professional legal rate (%)<input className="bf-input" type="number" step="0.01" min="0" name="legalRate" required /></label>
          <label className="bf-field">Official source URL<input className="bf-input" type="url" name="sourceUrl" required /></label>
        </div>
        <button className="bf-button-primary" disabled={busy}>Add rate period</button>
      </form>
      <p role="status" className="text-sm">{feedback}</p>
    </section>
  );
}
