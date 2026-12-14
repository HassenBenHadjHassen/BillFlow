import { requireAuth } from "@/lib/auth";
import { SettingsService } from "@/services/settings.service";
import { SettingsClient } from "@/components/settings/settings-client";
import { InvoiceComplianceSettings } from "@/components/settings/invoice-compliance-settings";
import db from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const session = await requireAuth();
  const [settings, issuers, periods] = await Promise.all([
    SettingsService.getCompanySettings(),
    db.invoiceIssuer.findMany({ orderBy: { legalName: "asc" } }),
    db.invoicePenaltyPeriod.findMany({ orderBy: { startsOn: "desc" } }),
  ]);
  return <><SettingsClient settings={settings} user={session} /><InvoiceComplianceSettings issuers={issuers} periods={periods} /></>;
}
