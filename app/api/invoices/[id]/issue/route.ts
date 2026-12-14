import { z } from "zod";
import { invoiceApiMutation } from "@/lib/invoice-api";
import { InvoiceIssuanceService } from "@/services/invoice-issuance.service";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return invoiceApiMutation(request, "api-issue-invoice:" + id, async (input, transaction) => {
    z.object({ confirmed: z.literal(true) }).strict().parse(input);
    const invoice = await InvoiceIssuanceService.issue(id, transaction);
    return { id, invoiceNumber: invoice.invoiceNumber, status: invoice.status };
  });
}
