import { z } from "zod";
import { invoiceApiMutation } from "@/lib/invoice-api";
import { createContractPaymentRequest } from "@/services/payment-request.service";

export async function POST(request: Request) {
  return invoiceApiMutation(request, "api-create-contract-payment-request", async (input, transaction, ownerId) => {
    const { invoiceId } = z.object({ invoiceId: z.string().min(1), confirmed: z.literal(true) }).strict().parse(input);
    const saved = await createContractPaymentRequest(invoiceId, { id: ownerId, source: "dashboard" }, transaction);
    return { id: saved.id, reference: saved.reference, invoiceId, pdfUrl: `/api/payment-requests/${encodeURIComponent(saved.id)}` };
  });
}
