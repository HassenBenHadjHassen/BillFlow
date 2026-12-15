-- Apply once after recurring-contract-billing-upgrade.sql.
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

ALTER TABLE "ContractPaymentRequest" RENAME TO "PreviousContractPaymentRequest";
CREATE TABLE "ContractPaymentRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invoiceId" TEXT NOT NULL REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "contractId" TEXT NOT NULL REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "installmentKey" TEXT NOT NULL,
  "activeInstallmentKey" TEXT,
  "reference" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'Pending',
  "cancelledAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "ContractPaymentRequest"
  ("id", "invoiceId", "contractId", "installmentKey", "activeInstallmentKey", "reference", "snapshot", "status", "createdAt")
SELECT "id", "invoiceId", "contractId", "installmentKey", "installmentKey", "reference", "snapshot",
  CASE WHEN "receiptDate" IS NULL THEN 'Pending' ELSE 'Paid' END, "createdAt"
FROM "PreviousContractPaymentRequest";

CREATE TABLE "ContractAdvanceReceipt" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "paymentRequestId" TEXT NOT NULL REFERENCES "ContractPaymentRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "amount" REAL NOT NULL,
  "receivedOn" DATETIME NOT NULL,
  "reference" TEXT,
  "evidence" TEXT
);
INSERT INTO "ContractAdvanceReceipt" ("id", "paymentRequestId", "amount", "receivedOn", "reference", "evidence")
SELECT "id", "id", json_extract("snapshot", '$.invoice.total'), "receiptDate", "receiptReference", "receiptEvidence"
FROM "PreviousContractPaymentRequest" WHERE "receiptDate" IS NOT NULL;

DROP TABLE "PreviousContractPaymentRequest";
CREATE UNIQUE INDEX "ContractPaymentRequest_reference_key" ON "ContractPaymentRequest"("reference");
CREATE UNIQUE INDEX "ContractPaymentRequest_activeInstallmentKey_key" ON "ContractPaymentRequest"("activeInstallmentKey");
CREATE INDEX "ContractPaymentRequest_invoiceId_idx" ON "ContractPaymentRequest"("invoiceId");
CREATE INDEX "ContractPaymentRequest_contractId_installmentKey_idx" ON "ContractPaymentRequest"("contractId", "installmentKey");
CREATE UNIQUE INDEX "ContractAdvanceReceipt_reference_key" ON "ContractAdvanceReceipt"("reference");
CREATE INDEX "ContractAdvanceReceipt_paymentRequestId_receivedOn_idx" ON "ContractAdvanceReceipt"("paymentRequestId", "receivedOn");

COMMIT;
