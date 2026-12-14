import { invoiceApiMutation } from "@/lib/invoice-api";
import { InvoiceSchema } from "@/schemas";
import { InvoiceService } from "@/services/invoice.service";

export function POST(request: Request) {
  return invoiceApiMutation(request, "api-create-invoice-draft", async (input, transaction) => {
    const draft = await InvoiceService.createInvoice(InvoiceSchema.parse(input), { transaction });
    return { id: draft.id, draftReference: draft.invoiceNumber, status: draft.status };
  });
}
