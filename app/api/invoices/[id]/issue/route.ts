import { z } from "zod";
import { invoiceApiMutation } from "@/lib/invoice-api";
import { InvoiceIssuanceService } from "@/services/invoice-issuance.service";
import { InvoiceService } from "@/services/invoice.service";
import { getSession } from "@/lib/auth";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await getSession()) return Response.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const { findings, nextInvoiceNumber } = await InvoiceService.previewDraft((await params).id);
    return Response.json({ findings, nextInvoiceNumber }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return Response.json({ error: "Choose an active draft." }, { status: 404 });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return invoiceApiMutation(request, "api-issue-invoice:" + id, async (input, transaction) => {
    z.object({ confirmed: z.literal(true) }).strict().parse(input);
    const invoice = await InvoiceIssuanceService.issue(id, transaction);
    return { id, invoiceNumber: invoice.invoiceNumber, status: invoice.status };
  });
}
