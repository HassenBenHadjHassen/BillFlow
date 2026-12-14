"use client";

import { INVOICE_PAYMENT_LABELS, INVOICE_PAYMENT_METHODS } from "@/lib/invoice-compliance";

export function purchaseOrderValue(value: unknown) {
  return value === "required" ? true : value === "not-required" ? false : null;
}

export function PurchaseOrderSelect({ value, inherit = false, onChange }: { value?: boolean | null; inherit?: boolean; onChange?: (value: boolean | null) => void }) {
  const selected = value == null ? "" : value ? "required" : "not-required";
  return <select name="purchaseOrderRequired" className="bf-select" {...(onChange
    ? { value: selected, onChange: (event) => onChange(purchaseOrderValue(event.target.value)) }
    : { defaultValue: selected })}>
    <option value="">{inherit ? "Inherit or confirm" : "Not yet confirmed"}</option>
    <option value="required">Purchase order required</option>
    <option value="not-required">Purchase order not required</option>
  </select>;
}

export function PaymentMethodSelect({ value, inherit = false }: { value?: string | null; inherit?: boolean }) {
  return <select name="paymentMethod" className="bf-select" defaultValue={value ?? ""}>
    <option value="">{inherit ? "Inherit payment method" : "Not yet confirmed"}</option>
    {INVOICE_PAYMENT_METHODS.map((method) => <option value={method} key={method}>{INVOICE_PAYMENT_LABELS[method]}</option>)}
  </select>;
}
