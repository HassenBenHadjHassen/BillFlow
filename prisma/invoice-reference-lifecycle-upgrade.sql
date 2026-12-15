-- Reserve active draft references and preserve legal and historical numbers.
-- An archived or cancelled reference is released only if its draft origin is recorded.
BEGIN IMMEDIATE;
CREATE INDEX IF NOT EXISTS "Invoice_invoiceNumber_idx" ON "Invoice"("invoiceNumber");
CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_reservedNumber_key" ON "Invoice"("invoiceNumber")
WHERE NOT (
  ("isArchived" = 1 OR "status" = 'Cancelled')
  AND "status" IN ('Draft', 'Cancelled')
  AND "source" IS 'Generated'
  AND "draftReference" IS "invoiceNumber"
  AND "issuedAt" IS NULL AND "sequenceNumber" IS NULL AND "sentAt" IS NULL
  AND "legalSnapshot" IS NULL AND "pdfSha256" IS NULL AND "paymentDate" IS NULL
);
DROP INDEX IF EXISTS "Invoice_invoiceNumber_key";
COMMIT;
