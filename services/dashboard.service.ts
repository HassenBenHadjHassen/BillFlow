import db from "@/lib/db";
import { invoiceLedgerStatus, pendingAdvanceReceipts, revenueInvoices } from "@/lib/invoice-accounting";
import { monthlyContractAmount } from "@/lib/contract-billing";
import {
  startOfMonth,
  endOfMonth,
  startOfYear,
  endOfYear,
  subMonths,
  format,
  differenceInCalendarDays,
} from "date-fns";
import { roundMoney, DEFAULT_ESTIMATED_TAX_RATE } from "@/lib/financial";
import { UpcomingEvent } from "@/types";

export class DashboardService {
  static async getDashboardData() {
    const now = new Date();
    const monthStart = startOfMonth(now);
    const monthEnd = endOfMonth(now);
    const yearStart = startOfYear(now);
    const yearEnd = endOfYear(now);

    // 1. Fetch payments for Revenue This Month and This Year
    const [registeredMonth, registeredYear, taxSettings, pendingAdvances, allInvoices] = await db.$transaction((tx) => Promise.all([
      tx.payment.findMany({
        where: { paymentDate: { gte: monthStart, lte: monthEnd } },
        select: { amount: true, invoice: { select: { currency: true } } },
      }),
      tx.payment.findMany({
        where: { paymentDate: { gte: yearStart, lte: yearEnd } },
        select: { amount: true },
      }),
      tx.companySettings.findFirst({ select: { estimatedTaxRate: true, defaultCurrency: true } }),
      pendingAdvanceReceipts(tx),
      tx.invoice.findMany({ where: revenueInvoices, include: {
        payments: { select: { amount: true } }, client: { select: { companyName: true } },
      } }),
    ]));
    const paymentsThisMonth = [...registeredMonth, ...pendingAdvances.filter(({ paymentDate }) => paymentDate >= monthStart && paymentDate <= monthEnd)];
    const paymentsThisYear = [...registeredYear, ...pendingAdvances.filter(({ paymentDate }) => paymentDate >= yearStart && paymentDate <= yearEnd)];

    const revenueThisMonth = roundMoney(paymentsThisMonth.reduce((sum, p) => sum + p.amount, 0));
    const revenueThisYear = roundMoney(paymentsThisYear.reduce((sum, p) => sum + p.amount, 0));

    let estimatedTax: { rate: number; amounts: { currency: string; amount: number }[] } | null = null;
    const rate = taxSettings ? taxSettings.estimatedTaxRate : DEFAULT_ESTIMATED_TAX_RATE;
    if (rate !== null) {
      const collectedByCurrency = new Map<string, number>();
      for (const { amount, invoice } of paymentsThisMonth) {
        const currency = invoice.currency.toUpperCase();
        collectedByCurrency.set(currency, (collectedByCurrency.get(currency) ?? 0) + amount);
      }
      if (!collectedByCurrency.size) collectedByCurrency.set(taxSettings?.defaultCurrency ?? "EUR", 0);
      estimatedTax = {
        rate,
        amounts: Array.from(collectedByCurrency)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([currency, collected]) => ({ currency, amount: roundMoney(roundMoney(collected) * (rate / 100)) })),
      };
    }

    // 2. Fetch all active invoices to compute Outstanding and Overdue
    let outstandingRevenue = 0;
    let overdueRevenue = 0;
    let overdueCount = 0;

    const statusCounts: Record<string, number> = {
      Draft: 0,
      Sent: 0,
      Paid: 0,
      PartiallyPaid: 0,
      Overdue: 0,
    };

    const clientRevenueMap: Record<string, number> = {};
    for (const { invoice, amount } of pendingAdvances) {
      const name = invoice.client.companyName;
      clientRevenueMap[name] = (clientRevenueMap[name] || 0) + amount;
    }

    for (const inv of allInvoices) {
      const paid = inv.payments.reduce((s, p) => s + p.amount, 0);
      const calc = invoiceLedgerStatus(inv, paid);

      outstandingRevenue += calc.remainingBalance;

      if (calc.status === "Overdue") {
        overdueRevenue += calc.remainingBalance;
        overdueCount++;
      }

      statusCounts[calc.status] = (statusCounts[calc.status] || 0) + 1;

      // Group revenue by client
      if (paid > 0) {
        const clientName = inv.client.companyName;
        clientRevenueMap[clientName] = (clientRevenueMap[clientName] || 0) + paid;
      }
    }

    outstandingRevenue = roundMoney(outstandingRevenue);
    overdueRevenue = roundMoney(overdueRevenue);

    // 3. Contracts and MRR (Monthly Recurring Revenue)
    const activeContracts = await db.contract.findMany({
      where: {
        isArchived: false,
        status: "Active",
      },
      select: { amount: true, billingFrequency: true, recurringInvoiceTerms: true },
    });

    const monthlyContractedRevenue = roundMoney(activeContracts.reduce((sum, contract) => sum + monthlyContractAmount(contract), 0));

    // 4. Last 12 Months Revenue Trend
    const monthlyTrend: Array<{ month: string; revenue: number; invoiced: number }> = [];
    for (let i = 11; i >= 0; i--) {
      const mDate = subMonths(now, i);
      const mStart = startOfMonth(mDate);
      const mEnd = endOfMonth(mDate);
      const label = format(mDate, "MMM yyyy");

      const [monthPayments, monthInvoices, monthAdvances] = await db.$transaction((tx) => Promise.all([
        tx.payment.aggregate({
          where: { paymentDate: { gte: mStart, lte: mEnd } },
          _sum: { amount: true },
        }),
        tx.invoice.aggregate({
          where: { ...revenueInvoices, issueDate: { gte: mStart, lte: mEnd } },
          _sum: { total: true },
        }),
        pendingAdvanceReceipts(tx, { gte: mStart, lte: mEnd }),
      ]));

      monthlyTrend.push({
        month: label,
        revenue: roundMoney((monthPayments._sum.amount || 0) + monthAdvances.reduce((sum, receipt) => sum + receipt.amount, 0)),
        invoiced: roundMoney(monthInvoices._sum.total || 0),
      });
    }

    // 5. Invoice Status Breakdown for Donut Chart
    const statusBreakdown = [
      { name: "Paid", count: statusCounts.Paid || 0, color: "#10b981" },
      { name: "Issued", count: statusCounts.Issued || 0, color: "#6366f1" },
      { name: "Sent", count: statusCounts.Sent || 0, color: "#3b82f6" },
      { name: "Partially Paid", count: statusCounts.PartiallyPaid || 0, color: "#f59e0b" },
      { name: "Overdue", count: statusCounts.Overdue || 0, color: "#ef4444" },
      { name: "Draft", count: statusCounts.Draft || 0, color: "#94a3b8" },
    ].filter((item) => item.count > 0);

    // 6. Top Clients by Revenue
    const revenueByClient = Object.entries(clientRevenueMap)
      .map(([name, amount]) => ({ name, revenue: roundMoney(amount) }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 6);

    // 7. Upcoming Events
    const upcomingEvents: UpcomingEvent[] = [];

    // Due recurring invoices
    const dueRecurring = await db.recurringBilling.findMany({
      where: {
        active: true,
        contract: { status: "Active", isArchived: false },
      },
      include: { contract: { include: { client: true } } },
      orderBy: { nextInvoiceDate: "asc" },
      take: 4,
    });

    for (const rec of dueRecurring) {
      const days = differenceInCalendarDays(new Date(rec.nextInvoiceDate), now);
      const isPast = days < 0;
      upcomingEvents.push({
        id: `rec-${rec.id}`,
        title: `Recurring Invoice: ${rec.contract.client.companyName}`,
        description: `${rec.contract.title} - ${rec.frequency} (€${rec.amount})`,
        date: rec.nextInvoiceDate,
        type: "recurring_due",
        badge: isPast ? `Due ${Math.abs(days)}d ago` : days === 0 ? "Due today" : `Due in ${days}d`,
        href: "/recurring",
      });
    }

    // Overdue or upcoming invoice due dates
    const pendingInvoices = await db.invoice.findMany({
      where: {
        isArchived: false,
        status: { in: ["Issued", "Sent", "PartiallyPaid", "Overdue"] },
        kind: { not: "CreditNote" },
      },
      include: { client: true, payments: true, correctionRoot: { select: { payments: true } } },
      orderBy: { dueDate: "asc" },
      take: 5,
    });

    for (const inv of pendingInvoices) {
      const days = differenceInCalendarDays(new Date(inv.dueDate), now);
      const received = (inv.correctionRoot?.payments ?? inv.payments).reduce((sum, payment) => sum + payment.amount, 0);
      const balance = roundMoney(inv.total - received);
      if (balance <= 0) continue;
      if (days < 0) {
        upcomingEvents.push({
          id: `inv-${inv.id}`,
          title: `Overdue: ${inv.invoiceNumber}`,
          description: `${inv.client.companyName} - ${balance} ${inv.currency}`,
          date: inv.dueDate,
          type: "invoice_overdue",
          badge: `${Math.abs(days)}d overdue`,
          href: `/invoices/${inv.id}`,
        });
      } else if (days <= 14) {
        upcomingEvents.push({
          id: `inv-${inv.id}`,
          title: `Due Soon: ${inv.invoiceNumber}`,
          description: `${inv.client.companyName} - ${balance} ${inv.currency}`,
          date: inv.dueDate,
          type: "invoice_due",
          badge: days === 0 ? "Due today" : `Due in ${days}d`,
          href: `/invoices/${inv.id}`,
        });
      }
    }

    // Expiring contracts
    const expiringContracts = await db.contract.findMany({
      where: {
        isArchived: false,
        status: "Active",
        endDate: { not: null },
      },
      include: { client: true },
      orderBy: { endDate: "asc" },
      take: 4,
    });

    for (const con of expiringContracts) {
      if (con.endDate) {
        const days = differenceInCalendarDays(new Date(con.endDate), now);
        if (days <= 45 && days >= 0) {
          upcomingEvents.push({
            id: `con-${con.id}`,
            title: `Expiring: ${con.title}`,
            description: `${con.client.companyName} - €${con.amount}/${con.billingFrequency.toLowerCase()}`,
            date: con.endDate,
            type: "contract_expiring",
            badge: days === 0 ? "Expires today" : `Expires in ${days}d`,
            href: `/contracts/${con.id}`,
          });
        }
      }
    }

    // Sort events by date
    upcomingEvents.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    return {
      metrics: {
        revenueThisMonth,
        revenueThisYear,
        estimatedTax,
        outstandingRevenue,
        overdueRevenue,
        overdueCount,
        activeContractsCount: activeContracts.length,
        monthlyContractedRevenue,
      },
      monthlyTrend,
      statusBreakdown,
      revenueByClient,
      upcomingEvents: upcomingEvents.slice(0, 8),
    };
  }
}
