-- Apply once after invoice-compliance-upgrade.sql and the production backup.
-- Adds nullable configuration fields. It performs no data backfill.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
ALTER TABLE "Client" ADD COLUMN "purchaseOrderRequired" BOOLEAN;
ALTER TABLE "Contract" ADD COLUMN "latePenaltyBasis" TEXT;
ALTER TABLE "Contract" ADD COLUMN "paymentMethod" TEXT;
ALTER TABLE "Contract" ADD COLUMN "purchaseOrderRequired" BOOLEAN;
ALTER TABLE "Contract" ADD COLUMN "issuerApproval" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "paymentMethod" TEXT;
ALTER TABLE "InvoiceIssuer" ADD COLUMN "defaultVatTreatment" TEXT;
ALTER TABLE "InvoiceIssuer" ADD COLUMN "defaultCurrency" TEXT;
ALTER TABLE "InvoiceIssuer" ADD COLUMN "paymentMethod" TEXT;
ALTER TABLE "CompanySettings" ADD COLUMN "defaultIssuerId" TEXT REFERENCES "InvoiceIssuer" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "CompanySettings_defaultIssuerId_idx" ON "CompanySettings" ("defaultIssuerId");
CREATE TEMP TABLE billflow_fk_check (violations INTEGER CHECK (violations = 0));
INSERT INTO billflow_fk_check SELECT count(*) FROM pragma_foreign_key_check;
DROP TABLE billflow_fk_check;
COMMIT;
PRAGMA foreign_key_check;
