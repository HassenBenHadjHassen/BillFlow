import { notFound } from "next/navigation";
import { ContractService } from "@/services/contract.service";
import { ContractDetailClient } from "@/components/contracts/contract-detail-client";
import { ContractInvoiceTerms } from "@/components/contracts/contract-invoice-terms";
import db from "@/lib/db";
import { requireAuth } from "@/lib/auth";
import { BillingPreferences } from "@/components/settings/billing-preferences";
import { RecurringDraftsSettings } from "@/components/contracts/recurring-drafts-settings";

export const dynamic = "force-dynamic";

export default async function ContractDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  await requireAuth();
  const [contract, issuers] = await Promise.all([
    ContractService.getContractById(id),
    db.invoiceIssuer.findMany({ where: { isArchived: false }, select: { id: true, legalName: true }, orderBy: { legalName: "asc" } }),
  ]);

  if (!contract) {
    notFound();
  }

  return <div className="bf-page"><ContractDetailClient contract={contract} /><ContractInvoiceTerms contract={contract} issuers={issuers} />
    {!contract.isArchived && <BillingPreferences level="contract" recordId={id} saved={contract.billingPreferences} />}
    {!contract.isArchived && !contract.recurringInvoiceTerms && <RecurringDraftsSettings contract={contract} />}
  </div>;
}
