import { getSession } from "@/lib/auth";
import { InvoiceComplianceError } from "@/lib/invoice-compliance";
import { BillFlowActionError, runMutation, type BillFlowTransaction } from "@/lib/mcp/mutations";
import { z } from "zod";

export async function invoiceApiMutation(
  request: Request,
  operation: string,
  run: (input: unknown, transaction: BillFlowTransaction, ownerId: string) => Promise<Record<string, unknown>>,
) {
  const session = await getSession();
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return Response.json({ error: "Send an application/json body." }, { status: 415 });
  }
  const requestId = request.headers.get("idempotency-key");
  if (!requestId || requestId.length < 8 || requestId.length > 120) {
    return Response.json({ error: "Supply an Idempotency-Key header containing 8 to 120 characters." }, { status: 400 });
  }
  try {
    const body: unknown = await request.json();
    const result = await runMutation(operation, session.id + ":" + requestId, body, (transaction) => run(body, transaction, session.id));
    return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof InvoiceComplianceError) return Response.json({ findings: error.findings }, { status: 422 });
    if (error instanceof z.ZodError) return Response.json({ errors: error.issues }, { status: 400 });
    if (error instanceof SyntaxError) return Response.json({ error: "Invalid JSON." }, { status: 400 });
    if (error instanceof BillFlowActionError) return Response.json({ error: error.message }, { status: 409 });
    if (error instanceof Error && /^(Choose |The issue date|The next legal|An invoice )/.test(error.message)) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    return Response.json({ error: "The invoice operation did not complete." }, { status: 500 });
  }
}
