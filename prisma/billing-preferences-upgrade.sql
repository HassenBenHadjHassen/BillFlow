BEGIN;
ALTER TABLE "Client" ADD COLUMN "billingPreferences" JSONB;
ALTER TABLE "Contract" ADD COLUMN "billingPreferences" JSONB;
ALTER TABLE "CompanySettings" ADD COLUMN "billingPreferences" JSONB;
ALTER TABLE "InvoiceIssuer" ADD COLUMN "billingPreferences" JSONB;
ALTER TABLE "InvoiceIssuer" ADD COLUMN "isArchived" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "RecurringBilling" ADD COLUMN "automaticDrafts" BOOLEAN NOT NULL DEFAULT false;
COMMIT;
