-- Apply once after invoice-configuration-upgrade.sql, before deploying the new build.
BEGIN IMMEDIATE;
CREATE TABLE "ConfigurationAudit" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorId" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "changes" TEXT NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ConfigurationAudit_entityId_createdAt_idx" ON "ConfigurationAudit"("entityId", "createdAt");
COMMIT;
