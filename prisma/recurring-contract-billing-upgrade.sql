PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
ALTER TABLE "Contract" ADD COLUMN "recurringInvoiceTerms" JSONB;
ALTER TABLE "Invoice" ADD COLUMN "billingMode" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "installmentSlot" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN "installmentTreatment" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "installmentEvidence" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "serviceApprovalEvidence" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "advanceInvoiceId" TEXT REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InvoiceItem" ADD COLUMN "billingCategory" TEXT;
ALTER TABLE "InvoiceItem" ADD COLUMN "performanceDate" DATETIME;
ALTER TABLE "InvoiceItem" ADD COLUMN "approvalEvidence" TEXT;
CREATE INDEX "Invoice_contractId_billingPeriodStart_installmentSlot_idx" ON "Invoice"("contractId", "billingPeriodStart", "installmentSlot");
CREATE UNIQUE INDEX "Invoice_advanceInvoiceId_key" ON "Invoice"("advanceInvoiceId");
CREATE TABLE "ContractPaymentRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "contractId" TEXT NOT NULL REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "installmentKey" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "receiptDate" DATETIME,
  "receiptReference" TEXT,
  "receiptEvidence" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ContractPaymentRequest_invoiceId_key" ON "ContractPaymentRequest"("invoiceId");
CREATE UNIQUE INDEX "ContractPaymentRequest_installmentKey_key" ON "ContractPaymentRequest"("installmentKey");
CREATE UNIQUE INDEX "ContractPaymentRequest_reference_key" ON "ContractPaymentRequest"("reference");
CREATE UNIQUE INDEX "ContractPaymentRequest_receiptReference_key" ON "ContractPaymentRequest"("receiptReference");
CREATE TABLE "HistoricalInstallmentReview" (
  "invoiceId" TEXT NOT NULL PRIMARY KEY REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "periodStart" DATETIME NOT NULL,
  "slot" INTEGER,
  "amount" REAL NOT NULL,
  "evidence" TEXT NOT NULL,
  "reviewedBy" TEXT NOT NULL,
  "reviewedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
COMMIT;
