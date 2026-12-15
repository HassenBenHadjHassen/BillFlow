import { z } from "zod";
import { getSession } from "@/lib/auth";
import { invoiceApiMutation } from "@/lib/invoice-api";
import { ContractAdvanceReceiptFields } from "@/schemas";
import { paymentRequestPdf, recordContractAdvance } from "@/services/payment-request.service";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await getSession()) return new Response("Authentication required", { status: 401 });
  try {
    const { reference, pdf } = await paymentRequestPdf((await params).id);
    return new Response(Buffer.from(pdf), { headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${reference}.pdf"`,
      "Cache-Control": "private, no-store",
    } });
  } catch {
    return new Response("Payment request unavailable", { status: 404 });
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return invoiceApiMutation(request, "api-record-contract-advance:" + id, async (input, transaction, ownerId) => {
    const { receipt } = z.object({ receipt: ContractAdvanceReceiptFields, confirmed: z.literal(true) }).strict().parse(input);
    const saved = await recordContractAdvance(id, receipt, { id: ownerId, source: "dashboard" }, transaction);
    return { id, invoiceId: saved.invoiceId, status: saved.status, receiptDate: saved.receipts.at(-1)?.receivedOn };
  });
}
