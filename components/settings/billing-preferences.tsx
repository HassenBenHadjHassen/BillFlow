"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { saveBillingPreferencesAction } from "@/actions/settings.actions";
import { INVOICE_PAYMENT_METHODS, VAT_TREATMENTS } from "@/lib/invoice-compliance";
import { invoiceThemes } from "@/lib/invoice";

type Props = {
  level: "application" | "issuer" | "client" | "contract";
  recordId?: string;
  saved: unknown;
  issuers?: { id: string; legalName: string }[];
};

export function BillingPreferences({ level, recordId, saved, issuers = [] }: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const values = (saved ?? {}) as Record<string, string | number | boolean | null>;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const numeric = new Set(["paymentTerms", "taxRate", "latePenaltyRate", "reminderDaysBeforeDue", "reminderDaysAfterDue"]);
    const changes = Object.fromEntries([...form].map(([key, raw]) => {
      const value = String(raw).trim();
      return [key, !value ? null : numeric.has(key) ? Number(value) : key === "showUnitPrice" ? value === "true" : value];
    }));
    setBusy(true);
    try {
      const result = await saveBillingPreferencesAction({ level, ...(recordId && { id: recordId }), changes });
      setMessage(result.success ? "Invoice preferences saved." : result.error ?? "Could not save.");
      if (result.success) router.refresh();
    } finally { setBusy(false); }
  }

  const value = (name: string) => String(values[name] ?? "");
  const select = (name: string, label: string, options: readonly string[]) => <label className="bf-field">{label}
    <select name={name} className="bf-select" defaultValue={value(name)}>
      <option value="">Inherit</option>
      {options.map((option) => <option key={option}>{option}</option>)}
    </select>
  </label>;

  return <details className="bf-card p-5" id={level === "application" ? "invoice-preferences" : "billing-preferences"}>
    <summary className="cursor-pointer font-semibold">{level === "application" ? "Invoice defaults and PDF content" : "Invoice preferences"}</summary>
    <form className="space-y-4 pt-4" onSubmit={save} key={JSON.stringify(values)}>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="bf-field">Suggested line description
          <input name="description" className="bf-input" maxLength={2000} defaultValue={value("description")} />
        </label>
        {select("operationType", "Default goods or services", ["Services", "Goods", "Mixed"])}
        {select("pdfTheme", "PDF theme", invoiceThemes)}
        <label className="bf-field">VAT exemption legal basis
          <input name="vatNotice" className="bf-input" maxLength={400} defaultValue={value("vatNotice")} />
        </label>
        <label className="bf-field">Unit prices on draft PDFs
          <select name="showUnitPrice" className="bf-select" defaultValue={value("showUnitPrice")}>
            <option value="">Inherit</option><option value="true">Show</option><option value="false">Hide when permitted</option>
          </select>
        </label>
        {level === "client" && <>
          <label className="bf-field">Preferred issuer for standalone invoices
            <select name="issuerId" className="bf-select" defaultValue={value("issuerId")}>
              <option value="">Inherit</option>{issuers.map(({ id, legalName }) => <option key={id} value={id}>{legalName}</option>)}
            </select>
          </label>
          <label className="bf-field">Billing currency
            <input name="currency" className="bf-input" pattern="[A-Z]{3}" maxLength={3} defaultValue={value("currency")} />
          </label>
          {select("vatTreatment", "VAT treatment", VAT_TREATMENTS)}
          <label className="bf-field">Agreed annual late rate (%)
            <input name="latePenaltyRate" className="bf-input" type="number" min="0" max="100" step="0.01" defaultValue={value("latePenaltyRate")} />
          </label>
        </>}
        {(level === "issuer" || level === "client") && <>
          <label className="bf-field">Payment deadline (days after issue)
            <input name="paymentTerms" className="bf-input" type="number" min="0" max="365" defaultValue={value("paymentTerms")} />
          </label>
          <label className="bf-field">Standard VAT rate (%)
            <input name="taxRate" className="bf-input" type="number" min="0" max="100" step="0.01" defaultValue={value("taxRate")} />
          </label>
        </>}
        {(level === "client" || level === "application") && <>
          {select("paymentMethod", "Payment method", INVOICE_PAYMENT_METHODS)}
          <label className="bf-field">Early-payment terms
            <input name="earlyDiscount" className="bf-input" maxLength={500} defaultValue={value("earlyDiscount")} />
          </label>
        </>}
        <label className="bf-field md:col-span-2">Default invoice notes
          <textarea name="notes" className="bf-input" rows={3} maxLength={5000} defaultValue={value("notes")} />
        </label>
      </div>
      {level === "application" && <fieldset className="space-y-3 border-t border-border pt-4" id="notifications">
        <legend className="font-semibold">Email and reminders</legend>
        <p className="text-sm text-muted-foreground">Use {"{number}"}, {"{amount}"}, {"{dueDate}"} and {"{sender}"} in templates. Leave reminder timing blank to disable its indicator.</p>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="bf-field">Reminder days before the deadline
            <input name="reminderDaysBeforeDue" className="bf-input" type="number" min="0" max="60" defaultValue={value("reminderDaysBeforeDue")} />
          </label>
          <label className="bf-field">Overdue reminder days after the deadline
            <input name="reminderDaysAfterDue" className="bf-input" type="number" min="1" max="365" defaultValue={value("reminderDaysAfterDue")} />
          </label>
          {(["invoiceEmail", "reminder"] as const).map((name) => {
            const label = name === "invoiceEmail" ? "Invoice email" : "Reminder";
            return <div key={name} className="space-y-3">
              <label className="bf-field">{label} subject
                <input name={name + "Subject"} className="bf-input" maxLength={160} defaultValue={value(name + "Subject")} />
              </label>
              <label className="bf-field">{label} message
                <textarea name={name + "Body"} className="bf-input" rows={4} maxLength={5000} defaultValue={value(name + "Body")} />
              </label>
            </div>;
          })}
        </div>
      </fieldset>}
      <button className="bf-button-primary" disabled={busy}>Save preferences</button>
      <p role="status" className="text-sm">{message}</p>
    </form>
  </details>;
}
