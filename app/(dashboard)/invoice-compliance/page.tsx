import Link from "next/link";
import { requireAuth } from "@/lib/auth";
import { auditInvoiceVault } from "@/services/invoice-audit-db";
import { filterAudit, type AuditFilters } from "@/services/invoice-audit.service";

export const dynamic = "force-dynamic";

export default async function InvoiceCompliancePage({ searchParams }: { searchParams: Promise<AuditFilters> }) {
  await requireAuth();
  const filters = await searchParams;
  const rows = await auditInvoiceVault();
  const matched = filterAudit(rows, filters);
  const query = new URLSearchParams(Object.entries(filters).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const options = {
    clientId: [...new Map(rows.filter(({ clientId }) => clientId).map(({ clientId, client }) => [clientId!, client]))],
    year: [...new Set(rows.flatMap(({ issueDate }) => issueDate ? [issueDate.slice(0, 4)] : []))].map((year) => [year, year]),
    status: [...new Set(rows.map(({ status }) => status))].map((status) => [status, status]),
    issuerId: [...new Map(rows.map(({ issuerId, issuer }) => [issuerId ?? "unassigned", issuer || "Unassigned"]))],
    issue: [...new Set(rows.flatMap(({ findings }) => findings.map(({ code }) => code)))].sort().map((issue) => [issue, issue.replaceAll("_", " ")]),
  } satisfies Record<string, string[][]>;
  const labels = { clientId: "Client", year: "Year", status: "Status", issuerId: "Legal issuer", issue: "Finding" };
  return (
    <div className="bf-page">
      <header className="bf-page-header">
        <div><h1 className="bf-title">Invoice Compliance</h1><p className="bf-subtitle">Original PDFs, historical findings and correction history.</p></div>
        <a className="bf-link" href={`/api/reports/invoice-compliance?${query}`}>Export CSV</a>
      </header>
      <form className="bf-card p-4 flex flex-wrap items-end gap-3">
        {Object.entries(options).map(([field, entries]) => {
          const name = field as keyof typeof labels;
          return <label className="bf-field" key={field}>{labels[name]}
            <select className="bf-select" name={field} defaultValue={filters[name] ?? ""}>
              <option value="">All</option>
              {entries.map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
          </label>;
        })}
        <button className="bf-button-primary">Apply filters</button>
      </form>
      <div className="bf-card overflow-x-auto">
        <table className="min-w-full text-left text-sm">
          <caption className="p-4 text-left text-slate-500">{matched.length} of {rows.length} records · {matched.filter(({ pdfInspected }) => pdfInspected).length} PDFs inspected</caption>
          <thead className="border-y border-border text-slate-500"><tr>
            {["Invoice", "Client / issuer", "Status", "Audit result", "Findings"].map((header) => <th className="px-4 py-3" key={header}>{header}</th>)}
          </tr></thead>
          <tbody>
            {matched.map((row) => <tr key={row.id} className="border-b border-border align-top">
              <td className="p-4">
                <Link className="bf-link font-semibold" href={row.id.startsWith("document:") ? "/documents#document-" + row.id.slice(9) : "/invoices/" + row.id}>{row.number}</Link>
                <p className="mt-1 text-slate-500">{row.issueDate || "Date unknown"}</p>
                {row.printedNumber && row.printedNumber !== row.number && <p>Printed {row.printedNumber}</p>}
              </td>
              <td className="p-4">{row.client || "Unassigned"}<p className="text-slate-500">{row.issuer || "Issuer to confirm"}</p></td>
              <td className="p-4">{row.status}</td>
              <td className="p-4 font-medium">{row.classification}</td>
              <td className="p-4">
                {row.findings.length > 0 && <ul className="list-disc space-y-1 pl-4">{row.findings.map(({ code, message }, index) => <li key={code + index}>{message}</li>)}</ul>}
              </td>
            </tr>)}
            {!matched.length && <tr><td className="p-5 text-slate-500" colSpan={5}>No invoice records match these filters.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
