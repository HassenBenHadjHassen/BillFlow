import { db } from "@/lib/db";
import { RecurringBillingService } from "@/services/recurring.service";

RecurringBillingService.generateAllDueInvoices(true)
  .then((report) => process.stdout.write(JSON.stringify(report, null, 2) + "\n"))
  .catch((error: unknown) => {
    process.stderr.write((error instanceof Error ? error.message : "Draft preparation failed.") + "\n");
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
