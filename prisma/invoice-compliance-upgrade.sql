-- Upgrade the pre-compliance BillFlow schema after the reviewed backup and audit.
PRAGMA foreign_keys=OFF;
BEGIN IMMEDIATE;

-- AlterTable
ALTER TABLE "Client" ADD COLUMN "billingAddress" TEXT;
ALTER TABLE "Client" ADD COLUMN "customerType" TEXT;
ALTER TABLE "Client" ADD COLUMN "siren" TEXT;

-- CreateTable
CREATE TABLE "InvoiceIssuer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "legalName" TEXT NOT NULL,
    "legalForm" TEXT NOT NULL,
    "companyName" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "address" TEXT,
    "billingAddress" TEXT,
    "city" TEXT,
    "postalCode" TEXT,
    "siren" TEXT,
    "siret" TEXT,
    "vatNumber" TEXT,
    "registration" TEXT,
    "shareCapital" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "logo" TEXT,
    "bankName" TEXT,
    "iban" TEXT,
    "bic" TEXT,
    "businessSize" TEXT,
    "earlyDiscount" TEXT,
    "latePenaltyRate" REAL,
    "sequencePrefix" TEXT NOT NULL,
    "sequenceNumber" INTEGER NOT NULL DEFAULT 0,
    "lastIssueDate" DATETIME,
    "cutoverApprovedAt" DATETIME,
    "cutoverReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "InvoicePenaltyPeriod" (
    "startsOn" DATETIME NOT NULL PRIMARY KEY,
    "ecbRate" REAL NOT NULL,
    "legalRate" REAL NOT NULL,
    "sourceUrl" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "InvoiceCorrection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "originalId" TEXT NOT NULL,
    "replacementId" TEXT NOT NULL,
    "creditNoteId" TEXT,
    "reason" TEXT NOT NULL,
    "approvedBy" TEXT NOT NULL,
    "paymentEvidence" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InvoiceCorrection_originalId_fkey" FOREIGN KEY ("originalId") REFERENCES "Invoice" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "InvoiceCorrection_replacementId_fkey" FOREIGN KEY ("replacementId") REFERENCES "Invoice" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "InvoiceCorrection_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "Invoice" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "InvoiceCorrectionApproval" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "originalId" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "approvedBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumedAt" DATETIME
);

-- RedefineTables
CREATE TABLE "new_Contract" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "clientId" TEXT NOT NULL,
    "issuerId" TEXT,
    "vatTreatment" TEXT,
    "invoiceTaxRate" REAL,
    "earlyDiscount" TEXT,
    "latePenaltyRate" REAL,
    "purchaseOrder" TEXT,
    "title" TEXT NOT NULL,
    "contractNumber" TEXT NOT NULL,
    "description" TEXT,
    "startDate" DATETIME NOT NULL,
    "endDate" DATETIME,
    "renewalDate" DATETIME,
    "amount" REAL NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EUR',
    "billingFrequency" TEXT NOT NULL DEFAULT 'Monthly',
    "paymentTerms" INTEGER NOT NULL DEFAULT 30,
    "status" TEXT NOT NULL DEFAULT 'Active',
    "signedDate" DATETIME,
    "notes" TEXT,
    "fileUrl" TEXT,
    "previousContractId" TEXT,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Contract_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Contract_issuerId_fkey" FOREIGN KEY ("issuerId") REFERENCES "InvoiceIssuer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Contract_previousContractId_fkey" FOREIGN KEY ("previousContractId") REFERENCES "Contract" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Contract" ("amount", "billingFrequency", "clientId", "contractNumber", "createdAt", "currency", "description", "endDate", "fileUrl", "id", "isArchived", "notes", "paymentTerms", "previousContractId", "renewalDate", "signedDate", "startDate", "status", "title", "updatedAt") SELECT "amount", "billingFrequency", "clientId", "contractNumber", "createdAt", "currency", "description", "endDate", "fileUrl", "id", "isArchived", "notes", "paymentTerms", "previousContractId", "renewalDate", "signedDate", "startDate", "status", "title", "updatedAt" FROM "Contract";
DROP TABLE "Contract";
ALTER TABLE "new_Contract" RENAME TO "Contract";
CREATE UNIQUE INDEX "Contract_contractNumber_key" ON "Contract"("contractNumber");
CREATE INDEX "Contract_clientId_idx" ON "Contract"("clientId");
CREATE INDEX "Contract_status_idx" ON "Contract"("status");
CREATE INDEX "Contract_startDate_idx" ON "Contract"("startDate");
CREATE INDEX "Contract_endDate_idx" ON "Contract"("endDate");
CREATE INDEX "Contract_isArchived_idx" ON "Contract"("isArchived");
CREATE TABLE "new_Invoice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "clientId" TEXT NOT NULL,
    "contractId" TEXT,
    "invoiceNumber" TEXT NOT NULL,
    "draftReference" TEXT,
    "issuerId" TEXT,
    "issuedAt" DATETIME,
    "sentAt" DATETIME,
    "sequenceNumber" INTEGER,
    "legalSnapshot" TEXT,
    "pdfSha256" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'Invoice',
    "correctionRootId" TEXT,
    "source" TEXT,
    "vatTreatment" TEXT,
    "serviceDate" DATETIME,
    "advancePaymentDate" DATETIME,
    "purchaseOrder" TEXT,
    "purchaseOrderRequired" BOOLEAN,
    "operationType" TEXT,
    "deliveryAddress" TEXT,
    "vatOnDebits" BOOLEAN,
    "earlyDiscount" TEXT,
    "latePenaltyRate" REAL,
    "issueDate" DATETIME NOT NULL,
    "dueDate" DATETIME NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EUR',
    "subtotal" REAL NOT NULL DEFAULT 0,
    "taxRate" REAL NOT NULL DEFAULT 20,
    "taxAmount" REAL NOT NULL DEFAULT 0,
    "total" REAL NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'Draft',
    "paymentDate" DATETIME,
    "billingPeriodStart" DATETIME,
    "billingPeriodEnd" DATETIME,
    "notes" TEXT,
    "showUnitPrice" BOOLEAN NOT NULL DEFAULT true,
    "vatNotice" TEXT,
    "pdfUrl" TEXT,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Invoice_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Invoice_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Invoice_issuerId_fkey" FOREIGN KEY ("issuerId") REFERENCES "InvoiceIssuer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Invoice_correctionRootId_fkey" FOREIGN KEY ("correctionRootId") REFERENCES "Invoice" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Invoice" ("billingPeriodEnd", "billingPeriodStart", "clientId", "contractId", "createdAt", "currency", "dueDate", "id", "invoiceNumber", "isArchived", "issueDate", "notes", "paymentDate", "pdfUrl", "showUnitPrice", "status", "subtotal", "taxAmount", "taxRate", "total", "updatedAt", "vatNotice") SELECT "billingPeriodEnd", "billingPeriodStart", "clientId", "contractId", "createdAt", "currency", "dueDate", "id", "invoiceNumber", "isArchived", "issueDate", "notes", "paymentDate", "pdfUrl", "showUnitPrice", "status", "subtotal", "taxAmount", "taxRate", "total", "updatedAt", "vatNotice" FROM "Invoice";
DROP TABLE "Invoice";
ALTER TABLE "new_Invoice" RENAME TO "Invoice";
CREATE UNIQUE INDEX "Invoice_invoiceNumber_key" ON "Invoice"("invoiceNumber");
CREATE INDEX "Invoice_correctionRootId_idx" ON "Invoice"("correctionRootId");
CREATE INDEX "Invoice_clientId_idx" ON "Invoice"("clientId");
CREATE INDEX "Invoice_contractId_idx" ON "Invoice"("contractId");
CREATE INDEX "Invoice_status_idx" ON "Invoice"("status");
CREATE INDEX "Invoice_issueDate_idx" ON "Invoice"("issueDate");
CREATE INDEX "Invoice_dueDate_idx" ON "Invoice"("dueDate");
CREATE INDEX "Invoice_billingPeriodStart_billingPeriodEnd_idx" ON "Invoice"("billingPeriodStart", "billingPeriodEnd");
CREATE INDEX "Invoice_isArchived_idx" ON "Invoice"("isArchived");
CREATE UNIQUE INDEX "Invoice_issuerId_sequenceNumber_key" ON "Invoice"("issuerId", "sequenceNumber");
CREATE TABLE "new_InvoiceItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "invoiceId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" REAL NOT NULL DEFAULT 1,
    "unitPrice" REAL NOT NULL DEFAULT 0,
    "discount" REAL NOT NULL DEFAULT 0,
    "taxRate" REAL NOT NULL DEFAULT 20,
    "total" REAL NOT NULL DEFAULT 0,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InvoiceItem_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_InvoiceItem" ("createdAt", "description", "id", "invoiceId", "position", "quantity", "taxRate", "total", "unitPrice") SELECT "createdAt", "description", "id", "invoiceId", "position", "quantity", "taxRate", "total", "unitPrice" FROM "InvoiceItem";
DROP TABLE "InvoiceItem";
ALTER TABLE "new_InvoiceItem" RENAME TO "InvoiceItem";
CREATE INDEX "InvoiceItem_invoiceId_idx" ON "InvoiceItem"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceIssuer_siren_key" ON "InvoiceIssuer"("siren");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceIssuer_sequencePrefix_key" ON "InvoiceIssuer"("sequencePrefix");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceCorrection_originalId_key" ON "InvoiceCorrection"("originalId");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceCorrection_replacementId_key" ON "InvoiceCorrection"("replacementId");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceCorrection_creditNoteId_key" ON "InvoiceCorrection"("creditNoteId");

-- CreateIndex
CREATE INDEX "InvoiceCorrectionApproval_originalId_draftId_idx" ON "InvoiceCorrectionApproval"("originalId", "draftId");

CREATE TEMP TABLE billflow_fk_check (violations INTEGER CHECK (violations = 0));
INSERT INTO billflow_fk_check SELECT count(*) FROM pragma_foreign_key_check;
DROP TABLE billflow_fk_check;

COMMIT;
PRAGMA foreign_keys=ON;
