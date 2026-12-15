"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { saveRecurringScheduleAction } from "@/actions/recurring.actions";
import { dateKey } from "@/lib/invoice-compliance";

export function RecurringDraftsSettings({ contract }: { contract: {
  id: string; startDate: Date; amount: number; currency: string;
  recurringBilling: { frequency: string; amount: number; nextInvoiceDate: Date; active: boolean; automaticDrafts: boolean } | null;
} }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const schedule = contract.recurringBilling;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await saveRecurringScheduleAction({ contractId: contract.id, frequency: form.get("frequency"),
        amount: Number(form.get("amount")), nextInvoiceDate: form.get("nextInvoiceDate"), active: form.has("active"),
        automaticDrafts: form.has("automaticDrafts") });
      setMessage(result.success ? "Draft schedule saved." : result.error ?? "Could not save.");
      if (result.success) router.refresh();
    } finally { setBusy(false); }
  }
  return <details className="bf-card p-5" id="recurring-drafts">
    <summary className="cursor-pointer font-semibold">Recurring drafts</summary>
    <form className="space-y-4 pt-4" onSubmit={save} key={JSON.stringify(schedule)}>
      <div className="grid gap-3 md:grid-cols-3">
        <label className="bf-field">Frequency<select name="frequency" className="bf-select" defaultValue={schedule?.frequency ?? "Monthly"}>
          <option>Weekly</option><option>Monthly</option><option>Quarterly</option><option>Yearly</option>
        </select></label>
        <label className="bf-field">Next period starts
          <input name="nextInvoiceDate" type="date" className="bf-input" required defaultValue={dateKey(schedule?.nextInvoiceDate ?? contract.startDate)} />
        </label>
        <label className="bf-field">Net amount ({contract.currency})
          <input name="amount" type="number" className="bf-input" min="0.01" step="0.01" required defaultValue={schedule?.amount ?? contract.amount} />
        </label>
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={schedule?.active ?? false} />Enable draft schedule</label>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="automaticDrafts" defaultChecked={schedule?.automaticDrafts ?? false} />Include in scheduled draft preparation</label>
      <button className="bf-button-primary" disabled={busy}>Save draft schedule</button>
      <p className="text-sm" role="status">{message}</p>
    </form>
  </details>;
}
