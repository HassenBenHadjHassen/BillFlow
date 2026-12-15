import { invoiceApiMutation } from "@/lib/invoice-api";
import { InvoiceFields } from "@/schemas";
import { InvoiceService } from "@/services/invoice.service";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return invoiceApiMutation(request, "api-update-invoice-draft:" + id, async (input, transaction, ownerId) => {
    const draft = await InvoiceService.updateDraft(id, InvoiceFields.partial().strict().parse(input), transaction, { id: ownerId, source: "dashboard" });
    return { id, draftReference: draft.invoiceNumber, status: draft.status };
  });
}
