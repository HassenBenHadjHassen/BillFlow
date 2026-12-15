import { describe, it, expect } from "vitest";
import { RecurringBillingService } from "@/services/recurring.service";
import { dateKey } from "@/lib/invoice-compliance";

describe("Recurring Billing Period Logic", () => {
  it("should calculate Monthly billing period correctly", () => {
    const baseDate = new Date("2026-10-01T00:00:00.000Z");
    const { periodStart, periodEnd, nextDate } = RecurringBillingService.calculatePeriod(
      baseDate,
      "Monthly"
    );

    expect(dateKey(periodStart)).toBe("2026-10-01");
    expect(dateKey(periodEnd)).toBe("2026-10-31");
    expect(dateKey(nextDate)).toBe("2026-11-01");
  });

  it("should calculate Quarterly billing period correctly", () => {
    const baseDate = new Date("2026-01-01T00:00:00.000Z");
    const { periodStart, periodEnd, nextDate } = RecurringBillingService.calculatePeriod(
      baseDate,
      "Quarterly"
    );

    expect(dateKey(periodStart)).toBe("2026-01-01");
    expect(dateKey(periodEnd)).toBe("2026-03-31");
    expect(dateKey(nextDate)).toBe("2026-04-01");
  });

  it("should calculate Yearly billing period correctly", () => {
    const baseDate = new Date("2026-01-01T00:00:00.000Z");
    const { periodStart, periodEnd, nextDate } = RecurringBillingService.calculatePeriod(
      baseDate,
      "Yearly"
    );

    expect(dateKey(periodStart)).toBe("2026-01-01");
    expect(dateKey(periodEnd)).toBe("2026-12-31");
    expect(dateKey(nextDate)).toBe("2027-01-01");
  });

  it("keeps a weekly schedule on the configured civil date", () => {
    const { periodStart, periodEnd, nextDate } = RecurringBillingService.calculatePeriod(new Date("2026-12-15"), "Weekly");
    expect([periodStart, periodEnd, nextDate].map(dateKey)).toEqual(["2026-12-15", "2026-12-21", "2026-12-22"]);
  });
});
