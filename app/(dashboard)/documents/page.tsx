import { DocumentService } from "@/services/document.service";
import { ClientService } from "@/services/client.service";
import { DocumentsClient } from "@/components/documents/documents-client";
import db from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function DocumentsPage() {
  const [documents, clients, contracts, invoices] = await Promise.all([
    DocumentService.getDocuments(),
    ClientService.getClients(),
    db.contract.findMany({ where: { isArchived: false }, orderBy: { title: "asc" },
      select: { id: true, clientId: true, title: true, contractNumber: true } }),
    db.invoice.findMany({ where: { isArchived: false }, orderBy: { issueDate: "desc" },
      select: { id: true, clientId: true, contractId: true, invoiceNumber: true } }),
  ]);

  return <DocumentsClient documents={documents} clients={clients} contracts={contracts} invoices={invoices} />;
}
