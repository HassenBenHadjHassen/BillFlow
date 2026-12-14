import { access, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { parseArgs } from "node:util";

type Row = Record<string, SQLOutputValue>;

async function main() {
  const { values } = parseArgs({ options: {
    database: { type: "string" }, vault: { type: "string" }, out: { type: "string" },
  } });
  if (!values.database || !values.vault || !values.out) throw new Error("Provide --database, --vault and --out.");
  const database = resolve(values.database);
  const vault = resolve(values.vault);
  const output = resolve(values.out);
  await Promise.all([access(database), access(vault)]);
  process.env.STORAGE_DIR = vault;
  const { auditInvoiceRecords, auditCsv } = await import("../services/invoice-audit.service");
  const store = new DatabaseSync(database, { readOnly: true });
  try {
    const tables = new Set(store.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name));
    for (const required of ["Invoice", "InvoiceItem", "Document", "Client", "Contract"]) {
      if (!tables.has(required)) throw new Error("The selected file is missing the BillFlow " + required + " table.");
    }
    function rows(table: string) {
      return tables.has(table) ? store.prepare('SELECT * FROM "' + table + '"').all() : [];
    }
    function index(entries: Row[]) {
      return new Map(entries.map((entry) => [entry.id, entry]));
    }
    function dates(entry: Row) {
      return Object.fromEntries(Object.entries(entry).map(([field, value]) => [
        field, value != null && typeof value === "number" && (field.endsWith("Date") || field.endsWith("At") || field.startsWith("billingPeriod"))
          ? new Date(value) : value,
      ]));
    }
    store.exec("PRAGMA query_only = ON; BEGIN");
    const clients = index(rows("Client"));
    const contracts = index(rows("Contract"));
    const issuers = rows("InvoiceIssuer");
    const issuerMap = index(issuers);
    const itemGroups = Map.groupBy(rows("InvoiceItem"), ({ invoiceId }) => invoiceId);
    const documents = rows("Document").map((document) => ({ ...document, isArchived: Boolean(document.isArchived) }));
    const invoices = rows("Invoice").map((invoice) => ({
      ...dates(invoice), contract: contracts.get(invoice.contractId), issuer: issuerMap.get(invoice.issuerId),
      client: clients.get(invoice.clientId) ?? { id: invoice.clientId, companyName: "" },
      items: itemGroups.get(invoice.id) ?? [],
    }));
    store.exec("COMMIT");
    type Inputs = Parameters<typeof auditInvoiceRecords>;
    const results = await auditInvoiceRecords(invoices as unknown as Inputs[0], documents as unknown as Inputs[1], issuers as unknown as Inputs[2]);
    await writeFile(output, auditCsv(results), { encoding: "utf8", flag: "wx" });
    const counts = Object.fromEntries([...Map.groupBy(results, ({ classification }) => classification)].map(([key, group]) => [key, group.length]));
    console.log(JSON.stringify({ records: results.length, inspected: results.filter(({ pdfInspected }) => pdfInspected).length, counts }));
  } finally { store.close(); }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The invoice audit did not complete.");
  process.exitCode = 1;
});
