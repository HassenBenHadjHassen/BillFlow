import { InvoiceService } from "@/services/invoice.service";
import { ClientService } from "@/services/client.service";
import { ContractService } from "@/services/contract.service";
import { InvoicesClient } from "@/components/invoices/invoices-client";

export const dynamic = "force-dynamic";

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const trash = (await searchParams).view === "trash";
  const [invoices, clients, contracts] = await Promise.all([
    InvoiceService.getInvoices({ archivedOnly: trash }),
    trash ? [] : ClientService.getClients(),
    trash ? [] : ContractService.getContracts(),
  ]);

  return <InvoicesClient key={trash ? "trash" : "active"} initialInvoices={invoices} clients={clients} contracts={contracts} trash={trash} />;
}
