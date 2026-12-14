import { notFound } from "next/navigation";
import { ContractService } from "@/services/contract.service";
import { ContractDetailClient } from "@/components/contracts/contract-detail-client";
import { ContractInvoiceTerms } from "@/components/contracts/contract-invoice-terms";
import db from "@/lib/db";
import { requireAuth } from "@/lib/auth";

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
    db.invoiceIssuer.findMany({ select: { id: true, legalName: true }, orderBy: { legalName: "asc" } }),
  ]);

  if (!contract) {
    notFound();
  }

  return <div className="bf-page"><ContractDetailClient contract={contract} /><ContractInvoiceTerms contract={contract} issuers={issuers} /></div>;
}
