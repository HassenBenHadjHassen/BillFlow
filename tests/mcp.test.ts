import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { PrismaClient } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { PDFParse } from "pdf-parse";
import { afterAll, beforeAll, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const storage = path.resolve(root, process.env.STORAGE_DIR || "storage");
const mcp = new Client({ name: "BillFlow tests", version: "1.0.0" });
let fixture: string;

async function call(name: string, args: Record<string, string>) {
  return CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
}

beforeAll(async () => {
  await mkdir(storage, { recursive: true });
  fixture = await mkdtemp(path.join(storage, "mcp-test-"));
  const database = "file:" + path.join(fixture, "fixtures.db").replaceAll("\\", "/");
  const schema = execFileSync(process.execPath, [
    "node_modules/prisma/build/index.js", "migrate", "diff", "--from-empty", "--to-schema-datamodel", "prisma/schema.prisma", "--script",
  ], { cwd: root, encoding: "utf8" });
  const sqlite = new DatabaseSync(path.join(fixture, "fixtures.db"));
  try { sqlite.exec(schema); }
  finally { sqlite.close(); }

  const db = new PrismaClient({ datasourceUrl: database });
  try {
    const client = await db.client.create({ data: { companyName: "Acme Test", email: "test@example.invalid" } });
    const contract = await db.contract.create({ data: {
      clientId: client.id, contractNumber: "CON-818", title: "Support", startDate: new Date("2025-01-01"), amount: 250, description: "Quarterly support agreement.",
    } });
    await db.invoice.create({ data: {
      clientId: client.id, contractId: contract.id, invoiceNumber: "INV-812", issueDate: new Date("2025-01-01"), dueDate: new Date("2025-02-01"),
      currency: "EUR", total: 250, status: "Sent", payments: { create: { amount: 100, paymentDate: new Date("2025-01-10"), paymentMethod: "Cash" } },
    } });
    await db.invoice.create({ data: {
      clientId: client.id, invoiceNumber: "INV-813", issueDate: new Date("2025-01-01"), dueDate: new Date("2025-02-01"),
      currency: "USD", total: 500, status: "Sent", payments: { create: { amount: 300, paymentDate: new Date("2025-01-10"), paymentMethod: "Cash" } },
    } });

    const agreement = await PDFDocument.create();
    for (let page = 1; page <= 4; page++) {
      agreement.addPage().drawText(`The quarterly support agreement terms on page ${page}.`, { x: 40, y: 680, size: 15 });
    }
    await writeFile(path.join(fixture, "contract.pdf"), await agreement.save());
    await writeFile(path.join(fixture, "tax.txt"), "2025 test tax balance: 450 EUR");

    const tax = await PDFDocument.create();
    tax.addPage().drawText("TAX DUE 450 EUR", { x: 70, y: 680, size: 32 });
    const renderer = new PDFParse({ data: await tax.save(), verbosity: 0 });
    try {
      const { pages } = await renderer.getScreenshot({ imageDataUrl: false });
      const scanned = await PDFDocument.create();
      const image = await scanned.embedPng(pages[0].data);
      scanned.addPage([image.width, image.height]).drawImage(image, { x: 0, y: 0 });
      await writeFile(path.join(fixture, "scanned-tax.pdf"), await scanned.save());
    } finally {
      await renderer.destroy();
    }

    await db.document.createMany({ data: [
      { id: "signed-test", type: "SignedContract", name: "Signed CON-818.pdf", fileUrl: "", storagePath: `${path.basename(fixture)}/contract.pdf`, fileSize: 1, mimeType: "application/pdf", contractId: contract.id },
      { id: "tax-test", type: "TaxDocument", name: "2025 Tax.txt", fileUrl: "", storagePath: `${path.basename(fixture)}/tax.txt`, fileSize: 1, mimeType: "text/plain" },
      { id: "scanned-tax-test", type: "TaxDocument", name: "2024 Scanned tax.pdf", fileUrl: "", storagePath: `${path.basename(fixture)}/scanned-tax.pdf`, fileSize: 1, mimeType: "application/pdf" },
      { id: "archived-test", type: "TaxDocument", name: "Archived 2025.txt", fileUrl: "", storagePath: `${path.basename(fixture)}/tax.txt`, fileSize: 1, mimeType: "text/plain", isArchived: true },
      { id: "excluded-test", type: "Identification", name: "2025 ID.txt", fileUrl: "", storagePath: `${path.basename(fixture)}/tax.txt`, fileSize: 1, mimeType: "text/plain" },
    ] });
  } finally {
    await db.$disconnect();
  }

  await mcp.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "scripts/mcp.ts"],
    cwd: root,
    env: { DATABASE_URL: database, STORAGE_DIR: storage, BILLFLOW_MCP_BASE_URL: "https://billflow.example" },
  }));
}, 25_000);

afterAll(async () => {
  await mcp.close();
  if (!fixture) return;
  for (const name of await readdir(fixture)) await unlink(path.join(fixture, name));
  await rmdir(fixture);
});

it("extracts text from a tax PDF with no text layer", async () => {
  const read = await call("fetch", { id: "document:scanned-tax-test" });
  expect(read.structuredContent?.text).toMatch(/TAX DUE 450 EUR/i);
  expect(read.structuredContent?.metadata).toMatchObject({ usedOcr: true });
}, 25_000);

it("advertises read-only tools and retrieves invoice data through the stdio process", async () => {
  const { tools } = await mcp.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    "search", "fetch", "billflow_collections", "list_clients", "get_financial_summary", "check_invoice_compliance", "list_contract_installments",
    "list_invoice_issuers", "get_invoice_audit", "preview_invoice_correction", "get_invoice_correction_history",
  ]);
  expect(tools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
  const search = await call("search", { query: "invoices INV-812" });
  const { results } = search.structuredContent as { results: { id: string }[] };
  const invoice = await call("fetch", { id: results[0].id });
  expect(JSON.parse(String(invoice.structuredContent?.text))).toMatchObject({ remainingBalance: 150, currency: "EUR" });
});

it("reads a signed attachment and follows its continuation without exposing storage paths", async () => {
  const search = await call("search", { query: "contracts CON-818" });
  const { results } = search.structuredContent as { results: { id: string }[] };
  const contract = await call("fetch", { id: results[0].id });
  const { attachments } = JSON.parse(String(contract.structuredContent?.text));
  expect(attachments[0].url).toBe("https://billflow.example/documents#document-signed-test");
  const first = await call("fetch", { id: attachments[0].id });
  expect(first.structuredContent?.text).toContain("terms on page 3");
  expect(first.structuredContent?.text).not.toContain("terms on page 4");
  const nextId = (first.structuredContent?.metadata as { nextId: string }).nextId;
  const last = await call("fetch", { id: nextId });
  expect(last.structuredContent?.text).toContain("terms on page 4");
});

it("reads tax contents, excludes archived and out-of-scope documents, and keeps currencies distinct", async () => {
  const search = await call("search", { query: "tax documents 2025" });
  const { results } = search.structuredContent as { results: { id: string }[] };
  expect(results.map(({ id }) => id)).toEqual(["document:tax-test"]);
  const read = await call("fetch", { id: "document:tax-test" });
  expect(read.structuredContent?.text).toBe("2025 test tax balance: 450 EUR");
  for (const id of ["document:archived-test", "document:excluded-test", "document:../fixtures.db"]) {
    const blocked = await call("fetch", { id });
    expect(blocked.isError).toBe(true);
  }
  const collections = await call("billflow_collections", { startDate: "2025-01-01", endDate: "2025-01-31" });
  expect(collections.structuredContent?.totals).toEqual([
    { currency: "EUR", amount: 100, paymentCount: 1 }, { currency: "USD", amount: 300, paymentCount: 1 },
  ]);
});
