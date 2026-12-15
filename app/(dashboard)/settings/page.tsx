import { requireAuth } from "@/lib/auth";
import { SettingsService } from "@/services/settings.service";
import { SettingsClient } from "@/components/settings/settings-client";
import { InvoiceComplianceSettings } from "@/components/settings/invoice-compliance-settings";
import { LegacyIssuerSetup } from "@/components/settings/legacy-issuer-setup";
import { BillingPreferences } from "@/components/settings/billing-preferences";
import Link from "next/link";
import db from "@/lib/db";
import { billingClientReadiness } from "@/services/issuer-configuration.service";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await requireAuth();
  const [settings, issuers, periods, clients, contracts] = await Promise.all([
    SettingsService.getCompanySettings(),
    db.invoiceIssuer.findMany({ where: { isArchived: false }, orderBy: { legalName: "asc" } }),
    db.invoicePenaltyPeriod.findMany({ orderBy: { startsOn: "desc" } }),
    billingClientReadiness(),
    db.contract.findMany({
      where: { status: "Active", isArchived: false, OR: [{ issuerId: null }, { latePenaltyBasis: { in: ["RequiresReview", "LegalInterest"] } }] },
      select: { id: true, title: true, contractNumber: true, issuerId: true, latePenaltyBasis: true },
      orderBy: { contractNumber: "asc" },
    }),
  ]);
  const defaultIssuer = issuers.find(({ id }) => id === settings.defaultIssuerId);
  return <>
    <SettingsClient settings={settings} user={session} />
    <BillingPreferences level="application" saved={settings.billingPreferences} />
    <nav aria-label="Billing settings" className="flex flex-wrap gap-4">
      <Link className="bf-link" href="#legal-issuers">Legal issuers</Link>
      <Link className="bf-link" href="#tax-and-compliance">Tax and compliance</Link>
      <Link className="bf-link" href="/contracts">Contract billing</Link>
      <Link className="bf-link" href="/recurring">Recurring drafts</Link>
      <Link className="bf-link" href="/invoice-compliance">Invoice audit</Link>
    </nav>
    <section className="bf-card p-6 space-y-3" id="invoice-readiness">
      <h2 className="bf-section-title">Invoice configuration checklist</h2>
      <ul className="space-y-2 text-sm">
        <li><Link className="bf-link" href={issuers.length ? "#legal-issuers" : "#legacy-issuer"}>Legal issuer</Link> · {issuers.length ? `${issuers.length} configured` : "Configure or import the French EI"}</li>
        <li><Link className="bf-link" href="#legal-issuers">Default issuer, VAT and currency</Link> · {defaultIssuer ? `${defaultIssuer.legalName} · ${defaultIssuer.defaultVatTreatment ?? "VAT to confirm"} · ${defaultIssuer.defaultCurrency ?? "currency to confirm"}` : "Choose the verified default"}</li>
        {defaultIssuer && <li><Link className="bf-link" href="#legal-issuers">Contact, banking and payment conditions</Link> · {
          !defaultIssuer.email || !defaultIssuer.phone || !defaultIssuer.bankName || !defaultIssuer.iban || !defaultIssuer.bic ||
            !defaultIssuer.earlyDiscount || !defaultIssuer.paymentMethod
            ? "Review missing settings" : "Contact, bank and payment terms recorded"
        }</li>}
        <li><Link className="bf-link" href="#legal-issuers">Numbering cutover</Link> · {defaultIssuer?.cutoverApprovedAt ? "Approved for the default issuer" : "Approval needed before first issuance"}</li>
        {contracts.map((contract) => <li key={contract.id}>
          <Link className="bf-link" href={`/contracts/${contract.id}#invoice-terms`}>{contract.contractNumber} · {contract.title}</Link>
          {contract.issuerId ? " · Review the late-payment clause" : " · Verify the issuer against the signed agreement"}
        </li>)}
      </ul>
      {clients.length > 0 && <details className="text-sm space-y-2">
        <summary className="cursor-pointer">Review {clients.length} client billing profiles</summary>
        <ul className="mt-2 space-y-1">
          {clients.map(({ id, name, findings, changes }) => <li key={id}><Link className="bf-link" href={`/clients/${id}`}>{name}</Link>
            <span className="text-slate-500"> · {[...findings, ...(Object.keys(changes).length ? ["Verified formatting or registration backfill available."] : [])].join(" ")}</span></li>)}
        </ul>
      </details>}
    </section>
    <LegacyIssuerSetup legacy={{ id: settings.id, companyName: settings.companyName }} />
    <InvoiceComplianceSettings issuers={issuers} periods={periods} defaultIssuerId={settings.defaultIssuerId} />
  </>;
}
