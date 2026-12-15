import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  CIBS_START, CGI_TOLERANCE_END, EI_START, dateKey, isFrench, isIndividualIssuer, normalizeBillingPhone, registrationDigits, resolveVatTreatment,
  validSiren, validSiret, type ComplianceFinding, type ComplianceInvoice, type LegalIssuer, type Party,
} from "@/lib/invoice-compliance";
import { readFullInvoicePdf, readVaultFile } from "@/lib/mcp/document-text";
import { calculateInvoiceTotals, roundMoney } from "@/lib/financial";
import type { InvoicePdfData } from "./pdf.service";

type AuditInvoice = ComplianceInvoice & {
  id: string;
  invoiceNumber: string;
  status: string;
  source?: string | null;
  issuerId?: string | null;
  sequenceNumber?: number | null;
  legalSnapshot?: string | null;
  pdfSha256?: string | null;
  pdfUrl?: string | null;
  client: Party & { id: string; customerType?: string | null };
  issuer?: (LegalIssuer & { id: string; sequencePrefix?: string | null }) | null;
  contract?: { issuerId?: string | null; clientId: string } | null;
  items: InvoicePdfData["items"];
};
type AuditDocument = { id: string; name: string; fileUrl: string; invoiceId: string | null; storagePath: string; isArchived: boolean; mimeType: string; type: string };
type Snapshot = { version: 1; issuerId: string; clientType: string; vatTreatment: string; pdf: InvoicePdfData };
type Evidence = { hash: string; text?: string; incomplete?: boolean; usedOcr?: boolean };
type Classification = "Compliant" | "Warning" | "Non-compliant" | "Requires manual review" | "Historical information unavailable";
export type AuditRow = {
  id: string; number: string; printedNumber: string | null; clientId: string | null; client: string; issuerId: string | null; issuer: string;
  issueDate: string; status: string; pdfInspected: boolean; classification: Classification; findings: ComplianceFinding[];
};

function comparable(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
}

function matchNumber(text: string) {
  const label = /(?:facture|invoice|avoir)\s*(?:n[o°º]\.?|num[eé]ro|number|#)\s*[:.]?\s*([\w./-]+)/i;
  const separate = /^\s*n[°º]\s*[:.]?\s*([\w./-]+)/im;
  return text.match(separate)?.[1] ?? text.match(label)?.[1] ?? null;
}

function payableAmount(text: string) {
  const amount = text.match(/(?:total\s+(?:net\s+a\s+payer|ttc|de\s+l'avoir)|net\s+a\s+payer|amount\s+due|total\s+due)\s*[:.]?\s*(-?\d(?:[\d ]*\d)?[,.]\d{2})(?:\s|€|$)/)?.[1];
  return amount == null ? null : Number(amount.replaceAll(" ", "").replace(",", "."));
}

function statedDate(text: string, label: RegExp) {
  const raw = text.match(label)?.[1];
  if (!raw) return null;
  const european = raw.match(/^(\d{2})[/.](\d{2})[/.](\d{4})$/);
  return european ? [european[3], european[2], european[1]].join("-") : raw;
}

function classification(findings: ComplianceFinding[], pdfInspected: boolean): Classification {
  if (findings.some(({ severity }) => severity === "Error")) return "Non-compliant";
  if (!pdfInspected || findings.some(({ severity }) => severity === "Unavailable")) return "Historical information unavailable";
  if (findings.some(({ severity }) => severity === "Review")) return "Requires manual review";
  return findings.length ? "Warning" : "Compliant";
}

export async function invoiceEvidence(storagePath: string): Promise<Evidence | null> {
  const file = await readVaultFile(storagePath).catch(() => null);
  if (!file) return null;
  const hash = createHash("sha256").update(file).digest("hex");
  return { hash, ...await readFullInvoicePdf(file).catch(() => ({})) };
}

function originalPdfPath(fileUrl?: string | null) {
  if (!fileUrl?.startsWith("/api/documents/stream?")) return null;
  return new URL(fileUrl, "https://billflow.invalid").searchParams.get("path");
}

function readSnapshot(invoice: AuditInvoice): Snapshot | null {
  try {
    const snapshot = JSON.parse(invoice.legalSnapshot ?? "null") as Snapshot | null;
    return snapshot?.version === 1 && snapshot.pdf?.company && snapshot.pdf?.client ? snapshot : null;
  } catch {
    return null;
  }
}

export async function auditInvoiceRecords(invoices: AuditInvoice[], documents: AuditDocument[], issuers: (LegalIssuer & { id: string })[] = []) {
  const evidence = new Map<string, Evidence | null>();
  const hashes = new Map<string, Set<string>>();
  const hashesByInvoice = new Map<string, Set<string>>();
  const documentsByInvoice = new Map<string, AuditDocument[]>();
  const activeDocs = documents.filter(({ mimeType, type }) => mimeType === "application/pdf" && type === "Invoice");
  const knownInvoiceIds = new Set(invoices.map(({ id }) => id));
  const linkHash = (hash: string, recordId: string, fileKey: string) => {
    const matches = hashes.get(hash) ?? new Set<string>();
    matches.add(fileKey);
    hashes.set(hash, matches);
    const fileHashes = hashesByInvoice.get(recordId) ?? new Set<string>();
    fileHashes.add(hash);
    hashesByInvoice.set(recordId, fileHashes);
  };
  const read = async (path: string) => {
    if (!evidence.has(path)) evidence.set(path, await invoiceEvidence(path));
    return evidence.get(path) ?? null;
  };
  for (const document of activeDocs) {
    const record = document.invoiceId && knownInvoiceIds.has(document.invoiceId) ? document.invoiceId : `document:${document.id}`;
    const candidates = documentsByInvoice.get(record) ?? [];
    candidates.push(document);
    documentsByInvoice.set(record, candidates);
    const file = await read(document.storagePath);
    if (file && !document.isArchived) linkHash(file.hash, record, document.id);
  }
  const rows: AuditRow[] = [];
  for (const invoice of invoices) {
    const findings: ComplianceFinding[] = [];
    const add = (code: string, message: string, severity: ComplianceFinding["severity"]) => findings.push({ code, message, severity });
    const linked = documentsByInvoice.get(invoice.id) ?? [];
    const exact = linked.find(({ fileUrl }) => fileUrl === invoice.pdfUrl);
    const path = exact?.storagePath ?? originalPdfPath(invoice.pdfUrl);
    const file = path ? await read(path) : null;
    if (file && !exact) linkHash(file.hash, invoice.id, invoice.id);
    const snapshot = readSnapshot(invoice);
    const issueDate = dateKey(invoice.issueDate);
    const text = comparable(file?.text ?? "");
    const issuerText = comparable(file?.text?.match(/(?:[ée]metteur|seller|issued by)\s*[:\n]\s*([\s\S]*?)(?:client\s*\/|bill to|customer|factur[ée] [àa])/i)?.[1] ?? file?.text ?? "");
    const pdfInspected = Boolean(text && !file?.incomplete);
    const printedNumber = matchNumber(file?.text ?? "");
    const inferredIssuer = issuers.find(({ siret, siren }) => {
      const id = registrationDigits(siret || siren);
      return id && issuerText.replace(/\s/g, "").includes(id);
    });
    const issuer = snapshot?.pdf.company ?? invoice.issuer ?? inferredIssuer;
    const issuerId = snapshot?.issuerId ?? invoice.issuerId ?? inferredIssuer?.id ?? null;
    const draft = invoice.status === "Draft";
    const b2b = (snapshot?.clientType ?? invoice.client.customerType) === "Business";
    const french = isFrench(issuer?.country);
    const treatment = snapshot?.vatTreatment ?? resolveVatTreatment(invoice.vatTreatment, invoice.vatNotice);
    if (!file) add("pdf_missing", "The original invoice PDF was not confirmed in the vault.", "Unavailable");
    else if (!pdfInspected) add("pdf_unreadable", "The original PDF could not be read in full.", "Unavailable");
    else if (file.usedOcr) add("pdf_ocr", "Text was recovered using OCR. Verify the original visually.", "Review");
    if (invoice.pdfSha256 && file?.hash && file.hash !== invoice.pdfSha256) {
      add("pdf_hash_mismatch", "The current PDF differs from the original issued bytes.", "Error");
    }
    if (draft) add("draft", "This record is currently a draft. Review issuance checks separately.", "Warning");
    if (!issuerId || !snapshot) add("historical_evidence", "Confirm the issuer, customer, tax treatment and terms against the original records.", "Review");
    if (invoice.contract && (invoice.contract.clientId !== invoice.client.id || (invoice.contract.issuerId && invoice.contract.issuerId !== issuerId))) {
      add("entity_association", "The invoice, client and contract issuer associations conflict.", "Error");
    }
    if (inferredIssuer && issuerId && issuerId !== inferredIssuer.id) add("entity_association", "The PDF displays a different configured issuer.", "Error");
    if (invoice.sequenceNumber == null && !draft) {
      add("sequence_unverified", "Check the original register for chronological numbering and continuity.", "Review");
      const embeddedDate = invoice.invoiceNumber.match(/^F(\d{4})(\d{2})(\d{2})-/);
      if (embeddedDate && embeddedDate.slice(1).join("-") !== issueDate) {
        add("number_date_mismatch", "The date embedded in the legacy invoice number differs from the recorded issue date.", "Review");
      }
    }
    if (roundMoney(invoice.subtotal + invoice.taxAmount) !== roundMoney(invoice.total)) {
      add("database_totals", "The database total differs from its subtotal plus VAT.", "Error");
    }
    if (invoice.items.length) {
      const computed = calculateInvoiceTotals(invoice.items);
      const sign = invoice.kind === "CreditNote" ? -1 : 1;
      const deduction = snapshot?.pdf.legal?.advanceDeduction;
      if (computed.total !== roundMoney(invoice.total * sign + (deduction?.total ?? 0)) ||
          computed.subtotal !== roundMoney(invoice.subtotal * sign + (deduction?.subtotal ?? 0)) ||
          computed.taxAmount !== roundMoney(invoice.taxAmount * sign + (deduction?.tax ?? 0))) {
        add("database_line_totals", "Database line items do not reconcile with invoice totals.", "Error");
      }
    }
    if (pdfInspected) {
      if (printedNumber && comparable(printedNumber) !== comparable(invoice.invoiceNumber)) add("number_mismatch", "The printed invoice number differs from the database number.", "Error");
      else if (!printedNumber) add("number_unreadable", "Verify the printed invoice number.", "Review");
      const matches = (value?: string | null) => Boolean(value?.trim() && text.includes(comparable(value)));
      const required = (ok: boolean, code: string, message: string) => {
        if (!ok) add(code, message, file?.usedOcr || draft ? "Review" : "Error");
      };
      const printedIssueDate = statedDate(text, /(?:date d'?\s*emission|issue date)\s*:\s*(\d{4}-\d{2}-\d{2}|\d{2}[/.]\d{2}[/.]\d{4})/);
      const printedDueDate = statedDate(text, /(?:date d'?\s*echeance|date de reglement|due date)\s*:\s*(\d{4}-\d{2}-\d{2}|\d{2}[/.]\d{2}[/.]\d{4})/);
      if (printedIssueDate) required(printedIssueDate === issueDate, "pdf_issue_date", "The printed issue date differs from the database.");
      if (printedDueDate) required(printedDueDate === dateKey(invoice.dueDate), "pdf_due_date", "The printed deadline differs from the database.");
      if (issuer && french) {
        const siren = registrationDigits(issuer.siren);
        const siret = registrationDigits(issuer.siret);
        const printedSiren = registrationDigits(issuerText.match(/\bsiren\s*[:.]?\s*((?:\d\s*){9})\b/)?.[1]);
        required(validSiren(siren) ? printedSiren === siren : validSiren(printedSiren), "issuer_siren", "Check the issuer SIREN on the original PDF.");
        if (isIndividualIssuer(issuer.legalForm)) {
          if (issueDate >= EI_START) required(/\bei\b|entrepreneur individuel/.test(issuerText), "issuer_ei", "The PDF is missing the EI designation.");
          if (!(validSiret(siret) ? issuerText.replace(/\s/g, "").includes(siret) : /siret\s*[:.]?\s*(?:\d\s*){14}\b/.test(issuerText))) {
            add("issuer_siret", "Verify the issuer establishment number on the PDF.", "Warning");
          }
        }
        if (issuer.address) required(matches(issuer.address), "issuer_address", "The issuer address is missing or differs from the identified profile.");
      }
      const client = snapshot?.pdf.client ?? invoice.client;
      if (client.address) required(matches(client.address), "client_address", "The client address is missing or differs from the billing record.");
      else add("client_address_unknown", "Verify the client billing address from historical evidence.", "Review");
      if (client.phone && !normalizeBillingPhone(client.phone, client.country)) add("client_phone", "Check the client phone formatting.", "Warning");
      if (issuer?.phone && !normalizeBillingPhone(issuer.phone, issuer.country)) add("issuer_phone", "Check the issuer phone formatting.", "Warning");
      if (/\b(?:tel(?:ephone)?|phone)\s*:\s*(?:\+33\s*0\d|\+\s*\+33)/.test(text)) add("pdf_phone", "The PDF contains an incorrectly formatted French dialing prefix.", "Warning");
      required(/periode|date de prestation|prestation ou frais du|date (?:de |d[e'] ?)?livraison|acompte (?:recu|verse)|service date|billing period/.test(text), "service_date", "Verify the stated delivery, service period or advance date.");
      if (treatment === "Franchise" || /\b293\s*b\b|\bl\.?\s*223\b/.test(text)) {
        const old = /\b293\s*b\b/.test(text);
        const current = /\bl\.?\s*223(?:-3)?\b/.test(text);
        required((old && issueDate <= CGI_TOLERANCE_END) || (current && issueDate >= CIBS_START), "vat_notice", "The PDF lacks a franchise notice applicable on the original issue date.");
      } else if (treatment === "ReverseCharge") required(/auto[- ]?liquidation/.test(text), "vat_notice", "The reverse-charge declaration is missing.");
      else if (treatment === "Exempt" && snapshot?.pdf.legal?.vatLegend) required(matches(snapshot.pdf.legal.vatLegend), "vat_notice", "The original PDF lacks the specific exemption basis.");
      else if (treatment !== "Standard" && invoice.taxAmount === 0) add("vat_treatment_unknown", "Establish the treatment for this zero-tax invoice.", "Review");
      if (french && b2b) {
        required(/escompte/.test(text), "early_discount", "The PDF lacks early-payment discount conditions.");
        required(/penalites?[^.]{0,80}\d[\d,. ]*%/.test(text), "late_penalties", "The PDF lacks an explicit late-payment penalty rate.");
        required(/40[,. ]*(?:00\s*)?(?:€|eur)/.test(text) && /recouvrement/.test(text), "recovery_fee", "The PDF lacks the €40 recovery indemnity.");
      }
      required(/echeance|date de reglement|due date|payable le/.test(text), "payment_deadline", "The PDF lacks an identifiable payment deadline.");
      const printedTotal = payableAmount(text);
      if (printedTotal === null) add("pdf_totals", "Verify the payable amount in the original PDF.", "Review");
      else if (printedTotal !== roundMoney(invoice.total)) add("pdf_totals_mismatch", "The printed payable amount differs from the database total.", file?.usedOcr ? "Review" : "Error");
      if (snapshot) {
        required(matches(snapshot.pdf.company.legalName), "pdf_issuer", "The PDF differs from the issuer name in the issuance snapshot.");
        required(matches(snapshot.pdf.client.companyName), "pdf_client", "The PDF differs from the client name in the issuance snapshot.");
        if (!printedIssueDate) required(matches(issueDate), "pdf_issue_date", "The PDF issue date differs from the database.");
        if (!printedDueDate) required(matches(dateKey(invoice.dueDate)), "pdf_due_date", "The PDF deadline differs from the database.");
      }
    }
    rows.push({
      id: invoice.id, number: invoice.invoiceNumber, printedNumber, clientId: invoice.client.id, client: invoice.client.companyName,
      issuerId, issuer: issuer?.legalName ?? "", issueDate, status: invoice.status, pdfInspected,
      classification: classification(findings, pdfInspected), findings,
    });
  }
  for (const [id, linked] of documentsByInvoice) {
    if (!id.startsWith("document:")) continue;
    const document = linked[0];
    const file = await read(document.storagePath);
    const inspected = Boolean(file?.text?.trim() && !file.incomplete);
    rows.push({
      id, number: basename(document.name), printedNumber: matchNumber(file?.text ?? ""), clientId: null, client: "", issuerId: null, issuer: "",
      issueDate: "", status: "Unlinked PDF", pdfInspected: inspected,
      classification: inspected ? "Requires manual review" : "Historical information unavailable",
      findings: [{ code: "unlinked_pdf", message: "Identify the original invoice represented by this vault document.", severity: inspected ? "Review" : "Unavailable" }],
    });
  }
  const numbers = new Map<string, AuditRow[]>();
  const recordedNumbers = new Map<string, number>();
  for (const row of rows) {
    if (!row.id.startsWith("document:") && row.status !== "Draft") {
      const key = comparable(row.number);
      recordedNumbers.set(key, (recordedNumbers.get(key) ?? 0) + 1);
    }
    if (!row.printedNumber || row.status === "Draft") continue;
    const key = comparable(row.printedNumber);
    const group = numbers.get(key) ?? [];
    group.push(row);
    numbers.set(key, group);
  }
  for (const row of rows) {
    if (row.status !== "Draft" && !row.id.startsWith("document:") && (recordedNumbers.get(comparable(row.number)) ?? 0) > 1) {
      row.findings.push({ code: "duplicate_recorded_number", message: "Multiple invoice records use the same normalized database number.", severity: "Error" });
    }
    if (row.printedNumber && (numbers.get(comparable(row.printedNumber))?.length ?? 0) > 1) {
      row.findings.push({ code: "duplicate_printed_number", message: "This printed number appears on multiple records.", severity: "Review" });
    }
    if ([...(hashesByInvoice.get(row.id) ?? [])].some((hash) => (hashes.get(hash)?.size ?? 0) > 1)) {
      row.findings.push({ code: "duplicate_upload", message: "Identical PDF bytes are present in multiple vault records.", severity: "Warning" });
    }
  }
  for (const issuer of issuers) {
    const ordered = invoices.filter((invoice) => invoice.issuerId === issuer.id && invoice.sequenceNumber != null)
      .sort((a, b) => a.sequenceNumber! - b.sequenceNumber!);
    for (let index = 1; index < ordered.length; index++) {
      const [last, current] = [ordered[index - 1], ordered[index]];
      if (current.sequenceNumber !== last.sequenceNumber! + 1 || dateKey(current.issueDate) < dateKey(last.issueDate)) {
        rows.find((row) => row.id === current.id)?.findings.push({ code: "sequence_gap", message: "Compare this number and date with the previous entry in the issuer sequence.", severity: "Error" });
      }
    }
  }
  return rows.map((row) => ({ ...row, classification: classification(row.findings, row.pdfInspected) }));
}

export type AuditFilters = { clientId?: string; year?: string; status?: string; issuerId?: string; issue?: string; invoiceId?: string };

export function filterAudit(rows: AuditRow[], filters: AuditFilters) {
  return rows.filter((row) => (!filters.invoiceId || row.id === filters.invoiceId) && (!filters.clientId || row.clientId === filters.clientId) &&
    (!filters.year || row.issueDate.slice(0, 4) === filters.year) && (!filters.status || row.status === filters.status) &&
    (!filters.issuerId || row.issuerId === filters.issuerId || (filters.issuerId === "unassigned" && !row.issuerId)) &&
    (!filters.issue || row.findings.some(({ code }) => code === filters.issue)));
}

export function auditCsv(rows: AuditRow[]) {
  const cell = (value: string) => '"' + (/^[\s]*[=+@-]/.test(value) ? "'" : "") + value.replaceAll('"', '""') + '"';
  return [
    ["Invoice", "Printed number", "Client", "Issuer", "Issue date", "Status", "PDF inspected", "Classification", "Finding", "Details"],
    ...rows.flatMap((row) => (row.findings.length ? row.findings : [{ code: "", message: "" }]).map(({ code, message }) => [
      row.number, row.printedNumber ?? "", row.client, row.issuer, row.issueDate, row.status, row.pdfInspected ? "Yes" : "No", row.classification, code, message,
    ])),
  ].map((line) => line.map(cell).join(",")).join("\r\n");
}
