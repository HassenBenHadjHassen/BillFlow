"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { applyLegacyIssuerAction, previewLegacyIssuerAction } from "@/actions/invoice-compliance.actions";
import { PaymentMethodSelect } from "@/components/invoices/invoice-term-fields";

type Preview = Extract<Awaited<ReturnType<typeof previewLegacyIssuerAction>>, { success: true }>["preview"];
type Review = { input: unknown; preview: Preview };

export function LegacyIssuerSetup({ legacy }: { legacy: { id: number; companyName: string } }) {
  const router = useRouter();
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const { clientId, clientSiren, normalizeClients, ...issuer } = Object.fromEntries(form);
    const input = {
      legacySettingsId: legacy.id, issuer: { ...issuer, country: "France", legalForm: "EI", businessSize: issuer.businessSize || null, paymentMethod: issuer.paymentMethod || null },
      client: clientId || clientSiren ? { id: clientId ?? "", siren: clientSiren ?? "" } : undefined,
      normalizeClients: normalizeClients === "on",
    };
    setBusy(true);
    setConfirmed(false);
    setReview(null);
    setMessage("");
    try {
      const result = await previewLegacyIssuerAction(input);
      if (result.success) setReview({ input, preview: result.preview });
      else setMessage(result.error);
    } finally { setBusy(false); }
  }

  async function apply() {
    if (!review || !confirmed) return;
    setBusy(true);
    try {
      const result = await applyLegacyIssuerAction(review.input, review.preview.fingerprint, confirmed);
      setMessage(result.success ? `Issuer configured. Updated ${result.updatedClients} client billing profiles.` : result.error);
      if (result.success) {
        setReview(null);
        setConfirmed(false);
        router.refresh();
      }
    } finally { setBusy(false); }
  }

  return <section className="bf-card p-6 space-y-4" id="legacy-issuer">
    <div>
      <h2 className="bf-section-title">Import a verified French EI</h2>
      <p className="text-sm text-slate-500">Preview a match against legacy profile {legacy.companyName}. The import uses its contact and bank details only when the identity matches.</p>
    </div>
    <form className="space-y-4" onSubmit={preview} onChange={() => { setReview(null); setConfirmed(false); }}>
      <div className="grid gap-3 md:grid-cols-3">
        {Object.entries({
          legalName: "Verified legal name", companyName: "Verified commercial name (if different)",
          siren: "SIREN", siret: "SIRET", address: "Street address", postalCode: "Postal code", city: "City",
          sequencePrefix: "Proposed numbering prefix", defaultCurrency: "Default currency",
        }).map(([field, label]) => <label className="bf-field" key={field}>{label}
          <input name={field} className="bf-input" required={field !== "companyName"} defaultValue={field === "defaultCurrency" ? "EUR" : undefined} />
        </label>)}
        <label className="bf-field">Verified VAT regime
          <select className="bf-select" name="defaultVatTreatment" required>
            <option value="">Select verified treatment</option><option value="Franchise">Franchise en base</option><option value="Standard">Standard VAT</option>
            <option value="ReverseCharge">Reverse charge</option><option value="Exempt">Other legal exemption</option>
          </select>
        </label>
        <label className="bf-field">Business size
          <select className="bf-select" name="businessSize">
            <option value="">Not yet confirmed</option><option value="Micro">Micro-enterprise</option>
            <option value="SME">Small or medium enterprise</option><option value="ETI">Mid-sized enterprise</option><option value="Large">Large enterprise</option>
          </select>
        </label>
        <label className="bf-field">Default payment method <PaymentMethodSelect /></label>
        <label className="bf-field">Early-payment terms<input className="bf-input" name="earlyDiscount" placeholder="Use néant only if confirmed" /></label>
        <label className="bf-field">Verified business client ID (optional)<input className="bf-input" name="clientId" /></label>
        <label className="bf-field">Verified client SIREN<input className="bf-input" name="clientSiren" /></label>
      </div>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="normalizeClients" />Include missing SIRENs derived from consistent French registrations and unambiguous French phone formatting.</label>
      <button className="bf-button-primary" disabled={busy}>Preview migration</button>
    </form>

    {review && <div className="space-y-3 rounded-lg border border-border p-4 text-sm">
      <h3 className="font-semibold">{review.preview.existingIssuerId ? "Existing issuer" : "Proposed issuer"}</h3>
      <p>{review.preview.details.legalName} EI · SIREN {review.preview.details.siren} · SIRET {review.preview.details.siret}</p>
      <p>{review.preview.details.address}, {review.preview.details.postalCode} {review.preview.details.city}, France</p>
      <p>{review.preview.details.currency} · {review.preview.details.vat} · Series {review.preview.details.sequencePrefix}</p>
      <p>
        Email {review.preview.details.emailAvailable ? "available" : "to confirm"} · Phone {review.preview.details.phoneAvailable ? "available" : "to confirm"} ·{" "}
        Bank {review.preview.details.bankAvailable ? "available" : "to confirm"} ·{" "}
        IBAN {review.preview.details.ibanEnding ? `ending ${review.preview.details.ibanEnding}` : "to confirm"} · BIC {review.preview.details.bicAvailable ? "available" : "to confirm"}
      </p>
      <p>The verified issuer becomes the default for standalone domestic French drafts. Numbering approval and contract reviews remain separate.</p>
      {review.preview.blockers.length > 0 && <ul className="list-disc space-y-1 pl-4 text-rose-700 dark:text-rose-300">
        {review.preview.blockers.map((finding) => <li key={finding}>{finding}</li>)}
      </ul>}
      {review.preview.audit.filter(({ changes }) => Object.keys(changes).length).map(({ id, name, changes }) => (
        <p key={id}><Link className="bf-link" href={`/clients/${id}`}>{name}</Link> · {[
          changes.siren && `SIREN ${changes.siren}`, changes.customerType && "Business customer", changes.phone && "Normalize telephone",
        ].filter(Boolean).join(" · ")}</p>
      ))}
      <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />I backed up the database and document vault, checked the ownership of the legacy details, and approve these changes.</label>
      <button className="bf-button-primary" type="button" disabled={busy || !confirmed || Boolean(review.preview.blockers.length)} onClick={apply}>Apply approved migration</button>
    </div>}
    <p role="status" className="text-sm">{message}</p>
  </section>;
}
