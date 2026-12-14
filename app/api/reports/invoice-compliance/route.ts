import { getSession } from "@/lib/auth";
import { auditInvoiceVault } from "@/services/invoice-audit-db";
import { auditCsv, filterAudit } from "@/services/invoice-audit.service";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!await getSession()) return new Response("Unauthorized", { status: 401 });
  const rows = filterAudit(await auditInvoiceVault(), Object.fromEntries(new URL(request.url).searchParams));
  return new Response(auditCsv(rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="billflow-invoice-compliance.csv"',
      "Cache-Control": "private, no-store",
    },
  });
}
