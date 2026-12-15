import { notFound } from "next/navigation";
import { ClientService } from "@/services/client.service";
import { ClientDetailClient } from "@/components/clients/client-detail-client";
import { BillingPreferences } from "@/components/settings/billing-preferences";
import db from "@/lib/db";
import { requireAuth } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function ClientDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  await requireAuth();
  const [client, issuers] = await Promise.all([
    ClientService.getClientById(id),
    db.invoiceIssuer.findMany({ where: { isArchived: false }, select: { id: true, legalName: true }, orderBy: { legalName: "asc" } }),
  ]);

  if (!client) {
    notFound();
  }

  return <div className="bf-page">
    <ClientDetailClient client={client} />
    {!client.isArchived && <BillingPreferences level="client" recordId={id} saved={client.billingPreferences} issuers={issuers} />}
  </div>;
}
