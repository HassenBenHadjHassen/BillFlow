"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { parseISO } from "date-fns";
import { ArrowLeft, Eye, Plus, Trash2 } from "lucide-react";
import { createInvoiceAction } from "@/actions/invoice.actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { calculateInvoiceTotals, calculateItemTotal, formatCurrency } from "@/lib/financial";
import { formatInvoiceNumber, INVOICE_TAX_RATE, type InvoiceParty, type InvoiceCompany } from "@/lib/invoice";
import { isFrench, VAT_TREATMENTS } from "@/lib/invoice-compliance";
import { chooseIssuerId, effectiveBilling } from "@/lib/billing-preferences";
import { addBillingDays } from "@/lib/contract-billing";
import { InvoicePreview } from "./invoice-preview";

type ClientChoice = InvoiceParty & { id: string; billingPreferences?: unknown; purchaseOrderRequired?: boolean | null };
type ContractChoice = {
  id: string;
  clientId: string;
  title: string;
  contractNumber: string;
  currency: string;
  paymentTerms: number;
  amount: number;
  issuerId?: string | null;
  vatTreatment?: string | null;
  invoiceTaxRate?: number | null;
  paymentMethod?: string | null;
  billingPreferences?: unknown;
};
type Line = { id: number; description: string; quantity: string; unitPrice: string };
type VatTreatment = (typeof VAT_TREATMENTS)[number];
const vatLabels: Record<VatTreatment, string> = {
  Franchise: "French franchise en base", Standard: "Standard VAT", ReverseCharge: "Reverse charge", Exempt: "Exempt",
};
const blankLine: Omit<Line, "id"> = { description: "", quantity: "1", unitPrice: "" };

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <div className="bf-field min-w-0">
    <label htmlFor={id} className="bf-label">{label}</label>
    {children}
  </div>;
}

export function InvoiceBuilder({
  clients, contracts, company, issuers, defaultIssuerId, today, importHref, initialClientId, initialContractId, initialAmount, initialPeriodStart, initialPeriodEnd,
}: {
  clients: ClientChoice[];
  contracts: ContractChoice[];
  company: { defaultCurrency: string; defaultPaymentTerms: number; defaultTaxRate: number; billingPreferences?: unknown };
  issuers: (InvoiceCompany & { id: string; legalName: string; defaultVatTreatment: string | null; defaultCurrency: string | null;
    paymentMethod: string | null; billingPreferences?: unknown })[];
  defaultIssuerId: string | null;
  today: string;
  importHref: string;
  initialClientId?: string;
  initialContractId?: string;
  initialAmount?: number;
  initialPeriodStart?: string;
  initialPeriodEnd?: string;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const nextLine = useRef(1);
  const submitting = useRef(false);
  const pendingRequest = useRef<{ input: string; id: string } | null>(null);
  const initialContract = contracts.find((contract) => (
    contract.id === initialContractId && clients.some((client) => client.id === contract.clientId)
    && (!initialClientId || contract.clientId === initialClientId)
  ));

  const [clientId, setClientId] = useState(initialContract?.clientId ?? clients.find((client) => client.id === initialClientId)?.id ?? "");
  const [contractId, setContractId] = useState(initialContract?.id ?? "");
  const [issuerId, setIssuerId] = useState("");
  const [numberOverride, setNumberOverride] = useState<string | null>(null);
  const [issueDate, setIssueDate] = useState(today);
  const [serviceDate, setServiceDate] = useState("");
  const [dueDateOverride, setDueDateOverride] = useState<string | null>(null);
  const [currencyOverride, setCurrencyOverride] = useState<string | null>(null);
  const [periodStart, setPeriodStart] = useState(initialPeriodStart ?? "");
  const [periodEnd, setPeriodEnd] = useState(initialPeriodEnd ?? "");
  const [notesOverride, setNotesOverride] = useState<string | null>(null);
  const [priceOverride, setPriceOverride] = useState<boolean | undefined>(undefined);
  const [vatOverride, setVatOverride] = useState<VatTreatment | "">("");
  const [lines, setLines] = useState<Line[]>(() => [{
    ...blankLine,
    id: 0,
    description: initialContract?.title ?? "",
    unitPrice: String(initialAmount ?? initialContract?.amount ?? ""),
  }]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const client = clients.find((entry) => entry.id === clientId);
  const clientContracts = contracts.filter((entry) => entry.clientId === clientId);
  const contract = clientContracts.find((entry) => entry.id === contractId);
  const inheritedIssuerId = chooseIssuerId(undefined, contract, client, defaultIssuerId);
  const issuer = issuers.find(({ id }) => id === (contract?.issuerId ?? (issuerId || inheritedIssuerId.value)));
  const defaults = effectiveBilling({ client, contract, issuer, application: company,
    invoice: { currency: currencyOverride, vatTreatment: vatOverride || null, notes: notesOverride, showUnitPrice: priceOverride } });
  const invoiceNumber = numberOverride ?? (client ? formatInvoiceNumber(client.companyName, parseISO(issueDate || today)) : "");
  const dueDate = dueDateOverride ?? (issueDate ? addBillingDays(issueDate, defaults.paymentTerms.value ?? 30) : "");
  const currency = defaults.currency.value ?? "EUR";
  const vatTreatment = defaults.vatTreatment.value;
  const taxRate = vatTreatment === "Standard" ? defaults.taxRate.value ?? INVOICE_TAX_RATE : INVOICE_TAX_RATE;
  const notes = defaults.notes.value ?? "";
  const showUnitPrice = defaults.showUnitPrice.value ?? true;
  const currencies = Array.from(new Set([currency, "EUR", "USD", "GBP", company.defaultCurrency]));
  const items = lines.map((line, index) => ({
    description: line.description.trim() || (index === 0 && line.unitPrice ? defaults.description.value ?? "" : ""),
    quantity: Number(line.quantity),
    unitPrice: Number(line.unitPrice),
    taxRate,
    total: calculateItemTotal(Number(line.quantity), Number(line.unitPrice)),
  }));
  const totals = calculateInvoiceTotals(items);

  function addLine(description = "") {
    const id = nextLine.current++;
    setLines((current) => [...current, { ...blankLine, id, description }]);
  }

  function updateLine(id: number, change: Partial<Omit<Line, "id">>) {
    setLines((current) => current.map((line) => line.id === id ? { ...line, ...change } : line));
  }

  function changeContract(value: string) {
    setContractId(value);
    setCurrencyOverride(null);
    setDueDateOverride(null);
    const next = clientContracts.find((entry) => entry.id === value);
    const useContractLine = lines.length === 1 && (
      (!lines[0].description && !lines[0].unitPrice)
      || (contract && lines[0].description === contract.title && lines[0].quantity === "1" && Number(lines[0].unitPrice) === contract.amount)
    );
    if (useContractLine) {
      setLines([{ ...blankLine, id: lines[0].id, description: next?.title ?? "", unitPrice: String(next?.amount ?? "") }]);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setError(null);
    try {
      const input = {
        clientId,
        contractId: contract?.id,
        issuerId: contract?.issuerId ? undefined : issuerId || undefined,
        invoiceNumber: numberOverride ?? undefined,
        issueDate,
        serviceDate: serviceDate || undefined,
        dueDate: dueDateOverride ?? undefined,
        currency: currencyOverride ?? undefined,
        notes: notesOverride ?? undefined,
        showUnitPrice: priceOverride,
        vatTreatment: vatOverride || undefined,
        billingPeriodStart: periodStart || undefined,
        billingPeriodEnd: periodEnd || undefined,
        items: items.filter((item) => item.description || item.unitPrice).map(({ description, quantity, unitPrice }) => ({
          description, quantity, unitPrice,
        })),
      };
      if (!input.items.length || input.items.some((item) => !item.description || item.quantity <= 0) ||
          lines.some((line) => line.description.trim() && line.unitPrice === "")) {
        setError("Enter a description, quantity and amount for each line item.");
        return;
      }
      const serialized = JSON.stringify(input);
      if (pendingRequest.current?.input !== serialized) pendingRequest.current = { input: serialized, id: crypto.randomUUID() };
      const result = await createInvoiceAction(input, pendingRequest.current.id);
      if (!result.success || !result.invoice) {
        setError(result.error || "Could not save this invoice.");
        return;
      }
      toast({ title: "Draft saved", description: result.invoice.invoiceNumber, type: "success" });
      router.push("/invoices/" + result.invoice.id);
    } catch {
      setError("Could not save this invoice. Please try again.");
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="bf-page">
      <header className="bf-page-header">
        <div>
          <Link href="/invoices" className="bf-link mb-3"><ArrowLeft className="h-3.5 w-3.5" /> Invoices</Link>
          <h1 className="bf-title">New invoice</h1>
          <p className="bf-subtitle">Choose a client, add your services, and preview the invoice before saving.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={!clients.length || saving} isLoading={saving}>Review invoice</Button>
        </div>
      </header>
      {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200">{error}</p>}

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <fieldset disabled={saving} className="min-w-0 space-y-5">
          <legend className="sr-only">Invoice editor</legend>
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>Invoice details</CardTitle>
                <Link href={importHref} className="bf-link">Record an existing invoice</Link>
              </div>
              <CardDescription>Use a client from your directory and optionally link a contract.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {!clients.length && <p className="text-sm text-slate-500">Add a client in the <Link href="/clients" className="font-medium underline">client directory</Link> to create an invoice.</p>}
              <div className="grid gap-4 sm:grid-cols-2">
                <Field id="invoice-client" label="Client">
                  <select id="invoice-client" required className="bf-select" value={clientId} onChange={(event) => {
                    changeContract("");
                    setClientId(event.target.value);
                    setIssuerId("");
                    setNumberOverride(null);
                  }}>
                    <option value="">Choose a client</option>
                    {clients.map((entry) => <option key={entry.id} value={entry.id}>{entry.companyName}</option>)}
                  </select>
                </Field>
                <Field id="invoice-contract" label="Contract (optional)">
                  <select id="invoice-contract" className="bf-select" value={contract?.id ?? ""} disabled={!clientContracts.length} onChange={(event) => changeContract(event.target.value)}>
                    <option value="">Standalone invoice</option>
                    {clientContracts.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
                  </select>
                </Field>
                <Field id="invoice-issue" label="Issue date">
                  <Input id="invoice-issue" type="date" required value={issueDate} onChange={(event) => setIssueDate(event.target.value)} />
                </Field>
                <Field id="invoice-due" label="Due date">
                  <Input id="invoice-due" type="date" required min={issueDate} value={dueDate} onChange={(event) => setDueDateOverride(event.target.value || null)} />
                  {dueDateOverride ? <button type="button" className="bf-link" onClick={() => setDueDateOverride(null)}>Use payment terms</button>
                    : <p className="text-xs text-muted-foreground">Payment terms from {defaults.paymentTerms.source ?? "application"} settings</p>}
                </Field>
                <Field id="invoice-service" label="Actual completion or delivery date">
                  <Input id="invoice-service" type="date" max={today} value={serviceDate} onChange={(event) => setServiceDate(event.target.value)} />
                </Field>
              </div>
              <details className="text-xs text-slate-600 dark:text-slate-300" open={initialPeriodStart || initialPeriodEnd ? true : undefined}>
                <summary className="cursor-pointer font-medium">Billing period (optional)</summary>
                <div className="mt-3 grid grid-cols-2 gap-4">
                  <Field id="invoice-period-start" label="Period start">
                    <Input id="invoice-period-start" type="date" value={periodStart} onChange={(event) => setPeriodStart(event.target.value)} />
                  </Field>
                  <Field id="invoice-period-end" label="Period end">
                    <Input id="invoice-period-end" type="date" min={periodStart || undefined} value={periodEnd} onChange={(event) => setPeriodEnd(event.target.value)} />
                  </Field>
                </div>
              </details>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Line items</CardTitle>
              <CardDescription>Add the services or products you’re billing for.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {lines.map((line, index) => (
                <div key={line.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-end gap-3 rounded-lg border border-border p-3">
                  <div className="col-span-2">
                    <Field id={"line-" + line.id + "-description"} label={"Description " + (index + 1)}>
                      <textarea id={"line-" + line.id + "-description"} maxLength={2000} rows={2} value={line.description}
                        placeholder={(index === 0 && defaults.description.value) || "e.g. Website maintenance"}
                        onChange={(event) => updateLine(line.id, { description: event.target.value })} className="w-full resize-y border bg-card px-3 py-2 text-sm" />
                    </Field>
                  </div>
                  <Button type="button" variant="ghost" size="icon" className="self-start" disabled={lines.length === 1} aria-label={"Remove item " + (index + 1)} onClick={() => setLines((current) => current.filter((item) => item.id !== line.id))}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                  <Field id={"line-" + line.id + "-quantity"} label="Quantity">
                    <Input id={"line-" + line.id + "-quantity"} type="number" min="0" step="any" value={line.quantity} onChange={(event) => updateLine(line.id, { quantity: event.target.value })} />
                  </Field>
                  <Field id={"line-" + line.id + "-price"} label="Unit price">
                    <Input id={"line-" + line.id + "-price"} type="number" min="0" step="any" value={line.unitPrice} onChange={(event) => updateLine(line.id, { unitPrice: event.target.value })} />
                  </Field>
                  <p className="min-w-0 self-center break-all text-right text-xs font-semibold tabular-nums">{formatCurrency(items[index].total, currency)}</p>
                </div>
              ))}
              <Button type="button" variant="outline" size="sm" disabled={lines.length >= 100} onClick={() => addLine()}>
                <Plus className="h-4 w-4" />Add line item
              </Button>
            </CardContent>
          </Card>

          <details className="bf-card p-5">
            <summary className="cursor-pointer font-semibold">Invoice options</summary>
            <div className="space-y-4 pt-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field id="invoice-issuer" label="Legal issuer">
                  <select id="invoice-issuer" className="bf-select" value={contract?.issuerId ?? issuerId} disabled={Boolean(contract?.issuerId)} onChange={(event) => setIssuerId(event.target.value)}>
                    <option value="">{issuer?.legalName ?? "To confirm"}{!issuerId && inheritedIssuerId.source ? ` · ${inheritedIssuerId.source}` : ""}</option>
                    {issuers.map(({ id, legalName }) => <option value={id} key={id}>{legalName}</option>)}
                  </select>
                </Field>
                <Field id="invoice-currency" label="Currency">
                  <select id="invoice-currency" className="bf-select" value={currencyOverride ?? ""} onChange={(event) => setCurrencyOverride(event.target.value || null)}>
                    <option value="">{currency} · {defaults.currency.source ?? "application"}</option>
                    {currencies.map((value) => <option key={value}>{value}</option>)}
                  </select>
                </Field>
                <Field id="invoice-number" label="Draft reference">
                  <Input id="invoice-number" maxLength={100} value={numberOverride ?? ""} placeholder={invoiceNumber || "Automatic"} onChange={(event) => setNumberOverride(event.target.value || null)} />
                </Field>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={showUnitPrice || isFrench(issuer?.country)} disabled={isFrench(issuer?.country)} onChange={(event) => setPriceOverride(event.target.checked)} />
                Show unit prices and line totals on the draft
              </label>
              <Field id="invoice-vat-note" label="VAT treatment">
                <select id="invoice-vat-note" className="bf-select" value={vatOverride} onChange={(event) => setVatOverride(event.target.value as VatTreatment | "")}>
                  <option value="">{!vatOverride && vatTreatment && VAT_TREATMENTS.some((value) => value === vatTreatment)
                    ? `${vatLabels[vatTreatment as VatTreatment]} · ${defaults.vatTreatment.source}` : "Use configured VAT treatment"}</option>
                  {VAT_TREATMENTS.map((vat) => <option value={vat} key={vat}>{vatLabels[vat]}</option>)}
                </select>
              </Field>
              <Field id="invoice-notes" label="Payment terms and notes">
                <textarea id="invoice-notes" rows={3} maxLength={5000} value={notes} onChange={(event) => setNotesOverride(event.target.value)} className="w-full border bg-card px-3 py-2 text-sm" />
              </Field>
              <p className="text-xs text-slate-500">Manage issuer identity and bank details in <Link href="/settings#legal-issuers" className="font-medium underline">Legal issuer settings</Link>.</p>
            </div>
          </details>
        </fieldset>

        <aside className="min-w-0 rounded-xl border border-border bg-muted p-3 sm:p-4 xl:sticky xl:top-0" aria-labelledby="invoice-preview-heading">
          <div className="mb-3 flex items-center justify-between gap-3 px-1">
            <h2 id="invoice-preview-heading" className="flex items-center gap-2 text-sm font-semibold"><Eye className="h-4 w-4" /> Live preview</h2>
            <span className="text-[10px] font-medium uppercase tracking-wider text-slate-500">PDF · French</span>
          </div>
          <InvoicePreview
            company={{ ...(issuer ?? { companyName: "Émetteur à confirmer" }), pdfTheme: defaults.pdfTheme.value }}
            client={client}
            contract={contract}
            invoice={{ invoiceNumber, issueDate, dueDate, currency, taxRate, notes: notes.trim(),
              showUnitPrice: isFrench(issuer?.country) || showUnitPrice, vatTreatment,
              paymentMethod: defaults.paymentMethod.value, operationType: defaults.operationType.value ?? (contract ? "Services" : null),
              vatNotice: defaults.vatNotice.value,
              billingPeriodStart: periodStart, billingPeriodEnd: periodEnd, ...totals }}
            items={items}
          />
        </aside>
      </div>
    </form>
  );
}
