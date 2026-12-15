import db from "@/lib/db";
import { InvoiceSchema, type InvoiceInput, type SaveInvoiceInput } from "@/schemas";
import { calculateInvoiceTotals, calculateInvoicePaymentStatus, calculateItemTotal, roundMoney } from "@/lib/financial";
import { formatInvoiceNumber, INVOICE_TAX_RATE } from "@/lib/invoice";
import { dateKey, frenchDate, resolveVatTreatment } from "@/lib/invoice-compliance";
import { addBillingDays, readRecurringTerms } from "@/lib/contract-billing";
import { effectiveBilling } from "@/lib/billing-preferences";
import { installmentKey, installmentPlan } from "./contract-billing.service";
import { BillFlowActionError, operationId, requestHash } from "@/lib/mcp/mutations";
import { InvoiceIssuanceService } from "./invoice-issuance.service";
import { invoiceInclude, invoiceTransaction, isDraft, itemOrder, persistInvoicePdf, prepareInvoiceDocument, resolveInvoiceContext, type InvoiceTransaction } from "./invoice-record";
import { StorageService } from "./storage.service";
import type { Prisma } from "@prisma/client";
import { auditConfiguration, type ConfigurationActor } from "./configuration-audit.service";
import { advanceReconciliation, cancelContractPaymentRequest, paymentRequestSummary, requestReceipts } from "./payment-request.service";
import { requireAvailableReference, reservedReferences } from "./invoice-reference";
import { PaymentService } from "./payment.service";

const trashSelect = {
  id: true, invoiceNumber: true, status: true, isArchived: true, clientId: true, contractId: true, issuedAt: true, source: true,
  installmentSlot: true, billingPeriodStart: true, updatedAt: true, total: true, currency: true,
  client: { select: { companyName: true } },
  paymentRequests: { where: { status: { not: "Cancelled" } }, include: { receipts: { orderBy: [{ receivedOn: "asc" }, { id: "asc" }] } } },
  _count: { select: { payments: true } },
} satisfies Prisma.InvoiceSelect;

type TrashInvoice = Prisma.InvoiceGetPayload<{ select: typeof trashSelect }>;
type DeletionScope = { invoiceId: string } | { statuses: string[] };

function describeDeletion(invoice: TrashInvoice) {
  const { id, invoiceNumber, status, isArchived, updatedAt, currency, total } = invoice;
  const linked = invoice.paymentRequests[0];
  const paymentRequest = linked ? paymentRequestSummary(linked) : null;
  let blocker: string | null = null;
  if (isArchived) blocker = "This invoice is already in Trash.";
  else if (linked && paymentRequest && (linked.status !== "Pending" || linked.receipts.length)) {
    blocker = invoice.issuedAt
      ? `Payment request ${linked.reference} has recorded receipts. Review the invoice payment ledger and use Invoice corrections for any approved accounting adjustment.`
      : advanceReconciliation(paymentRequest);
  } else if (status === "Draft" && invoice._count.payments) {
    blocker = "This draft has recorded invoice payments. Reconcile the entries against the bank statement and review any corrections with your accountant.";
  } else if (status !== "Cancelled" && !isDraft(invoice)) {
    blocker = "Only unissued drafts and cancelled invoices can move to Trash. Review the invoice and use Invoice corrections if it was issued in error.";
  } else if (linked && invoice._count.payments) {
    blocker = `The invoice has recorded payments. Review its payment ledger before closing payment request ${linked.reference}.`;
  }
  return { id, invoiceNumber, status, updatedAt, currency, total, clientName: invoice.client.companyName,
    clientId: invoice.clientId, contractId: invoice.contractId,
    paymentRequest, blocker, cancelPaymentRequest: Boolean(linked && !blocker) };
}

function prepareItems(input: InvoiceInput["items"], treatment?: string | null, defaultRate?: number | null) {
  const items = input.map((item, position) => ({
    ...item, position, taxRate: treatment === "Standard" ? item.taxRate ?? defaultRate ?? INVOICE_TAX_RATE : INVOICE_TAX_RATE,
    performanceDate: item.performanceDate ? new Date(item.performanceDate) : null,
    total: calculateItemTotal(item.quantity, item.unitPrice, item.discount),
  }));
  const totals = calculateInvoiceTotals(items);
  if (!Number.isSafeInteger(Math.round(totals.total * 100))) throw new Error("The invoice total is too large.");
  const rates = new Set(items.map(({ taxRate }) => taxRate));
  return { items, totals: { ...totals, taxRate: rates.size === 1 ? items[0].taxRate : 0 } };
}

function legalFields(data: InvoiceInput) {
  return {
    vatNotice: data.vatNotice || null,
    vatTreatment: resolveVatTreatment(data.vatTreatment, data.vatNotice),
    billingPeriodStart: data.billingPeriodStart ? new Date(data.billingPeriodStart) : null,
    billingPeriodEnd: data.billingPeriodEnd ? new Date(data.billingPeriodEnd) : null,
    serviceDate: data.serviceDate ? new Date(data.serviceDate) : null,
    advancePaymentDate: data.advancePaymentDate ? new Date(data.advancePaymentDate) : null,
    billingMode: data.billingMode ?? null,
    installmentSlot: data.installmentSlot ?? null,
    installmentTreatment: data.installmentTreatment ?? null,
    installmentEvidence: data.installmentEvidence ?? null,
    serviceApprovalEvidence: data.serviceApprovalEvidence ?? null,
    advanceInvoiceId: data.advanceInvoiceId ?? null,
    purchaseOrder: data.purchaseOrder ?? null,
    purchaseOrderRequired: data.purchaseOrderRequired ?? null,
    paymentMethod: data.paymentMethod ?? null,
    operationType: data.operationType ?? null,
    deliveryAddress: data.deliveryAddress ?? null,
    vatOnDebits: data.vatOnDebits ?? null,
    earlyDiscount: data.earlyDiscount ?? null,
    latePenaltyRate: data.latePenaltyRate ?? null,
  };
}

export class InvoiceService {
  /** Generates an invoice name from today's date and the client's company. */
  static async generateInvoiceNumber(clientId: string): Promise<string> {
    const client = await db.client.findUnique({ where: { id: clientId }, select: { companyName: true } });
    if (!client) throw new Error("Client not found");
    return formatInvoiceNumber(client.companyName);
  }

  static async getInvoices(filters?: {
    clientId?: string;
    contractId?: string;
    status?: string;
    showArchived?: boolean;
    archivedOnly?: boolean;
    offset?: number;
    limit?: number;
  }) {
    const where: Prisma.InvoiceWhereInput = {
      isArchived: filters?.archivedOnly ? true : filters?.showArchived ? undefined : false,
      ...(filters?.archivedOnly && { AND: { status: { in: ["Draft", "Cancelled"] } } }),
    };

    if (filters?.clientId) where.clientId = filters.clientId;
    if (filters?.contractId) where.contractId = filters.contractId;
    if (filters?.status && filters.status !== "ALL") where.status = filters.status;

    const invoices = await db.invoice.findMany({
      where,
      orderBy: [{ issueDate: "desc" }, { id: "desc" }],
      skip: filters?.offset,
      take: filters?.limit,
      include: {
        client: true,
        contract: true,
        items: { orderBy: itemOrder },
        payments: true,
        correctionRoot: { select: { payments: true } },
      },
    });

    return invoices.map((inv) => {
      const paid = (inv.kind === "CreditNote" ? [] : inv.correctionRoot?.payments ?? inv.payments).reduce((sum, p) => sum + p.amount, 0);
      const paymentCalc = calculateInvoicePaymentStatus(
        inv.total,
        paid,
        inv.dueDate,
        inv.status
      );

      return {
        ...inv,
        amountPaid: paymentCalc.amountPaid,
        remainingBalance: paymentCalc.remainingBalance,
        computedStatus: paymentCalc.status,
      };
    });
  }

  static async getInvoiceById(id: string) {
    const invoice = await db.invoice.findUnique({
      where: { id },
      include: {
        client: true,
        contract: true,
        items: { orderBy: itemOrder },
        payments: {
          orderBy: { paymentDate: "desc" },
        },
        documents: {
          orderBy: { uploadedAt: "desc" },
        },
        correctionRoot: { select: { payments: { orderBy: { paymentDate: "desc" } } } },
      },
    });

    if (!invoice) return null;

    const payments = invoice.kind === "CreditNote" ? [] : invoice.correctionRoot?.payments ?? invoice.payments;
    const paid = payments.reduce((sum, p) => sum + p.amount, 0);
    const paymentCalc = calculateInvoicePaymentStatus(
      invoice.total,
      paid,
      invoice.dueDate,
      invoice.status
    );

    return {
      ...invoice,
      payments,
      amountPaid: paymentCalc.amountPaid,
      remainingBalance: paymentCalc.remainingBalance,
      computedStatus: paymentCalc.status,
    };
  }

  /**
   * Saves an existing/ready invoice and optionally uploads its PDF document.
   */
  static async saveInvoiceWithFile(
    data: SaveInvoiceInput,
    file?: { buffer: Buffer; fileName: string; mimeType: string } | null,
    options?: { markAsPaid?: boolean; paymentDate?: string; paymentMethod?: string; transaction?: InvoiceTransaction }
  ) {
    const issueDate = new Date(data.issueDate);
    const dueDate = new Date(data.dueDate);
    const subtotal = roundMoney(data.subtotal);
    const taxRate = data.taxRate ?? INVOICE_TAX_RATE;
    const taxAmount = roundMoney(data.taxAmount ?? 0);
    const total = roundMoney(data.total);
    if (!Number.isFinite(issueDate.getTime()) || !Number.isFinite(dueDate.getTime()) || dueDate < issueDate ||
        total !== roundMoney(subtotal + taxAmount)) throw new Error("Review the original dates and invoice totals before importing.");

    const save = async ({ tx, trackFile }: InvoiceTransaction) => {
      await requireAvailableReference(tx, data.invoiceNumber);

      // 2. Upload file to local storage if provided
      let pdfUrl: string | null = null;
      let storagePath: string | null = null;
      let fileSize = 0;
      let fileName = "";

      if (file && file.buffer && file.buffer.length > 0) {
        fileName = file.fileName || `${data.invoiceNumber}.pdf`;
        const uploaded = await StorageService.uploadFile(
          file.buffer,
          fileName,
          file.mimeType || "application/pdf",
          `invoices/imports/${crypto.randomUUID()}`
        );
        if (uploaded.mimeType !== "application/pdf") {
          trackFile(uploaded.storagePath);
          throw new Error("Choose an original PDF invoice.");
        }
        trackFile(uploaded.storagePath);
        pdfUrl = uploaded.fileUrl;
        storagePath = uploaded.storagePath;
        fileSize = uploaded.fileSize;
      }

      // 3. Determine initial status
      let initialStatus = data.status || "Sent";
      if (options?.markAsPaid || data.status === "Paid") {
        initialStatus = "Paid";
      }

      const chosenPaymentDate = options?.paymentDate
        ? new Date(options.paymentDate)
        : (data.paymentDate ? new Date(data.paymentDate) : null);
      if (initialStatus === "Paid" && (!dateKey(chosenPaymentDate) || dateKey(chosenPaymentDate) > frenchDate())) {
        throw new Error("Enter the date of the payment you received.");
      }
      if (!await tx.client.findFirst({ where: { id: data.clientId, isArchived: false } })) throw new Error("Choose an active client.");
      if (data.contractId && !await tx.contract.findFirst({ where: { id: data.contractId, clientId: data.clientId, isArchived: false } })) {
        throw new Error("Choose an active contract belonging to this client.");
      }

      // 4. Create the invoice record
      const invoice = await tx.invoice.create({
        data: {
          clientId: data.clientId,
          contractId: data.contractId || null,
          invoiceNumber: data.invoiceNumber,
          issueDate,
          dueDate,
          currency: data.currency || "EUR",
          subtotal,
          taxRate,
          taxAmount,
          total,
          status: initialStatus,
          source: "Imported",
          paymentDate: initialStatus === "Paid" ? chosenPaymentDate : null,
          notes: data.notes || null,
          pdfUrl,
          billingPeriodStart: data.billingPeriodStart ? new Date(data.billingPeriodStart) : null,
          billingPeriodEnd: data.billingPeriodEnd ? new Date(data.billingPeriodEnd) : null,
        },
        include: {
          client: true,
          contract: true,
          payments: true,
        },
      });

      // 5. If file was uploaded, create a Document record
      if (pdfUrl && storagePath) {
        await tx.document.create({
          data: {
            name: fileName,
            type: "Invoice",
            fileUrl: pdfUrl,
            storagePath,
            fileSize,
            mimeType: file?.mimeType || "application/pdf",
            clientId: invoice.clientId,
            contractId: invoice.contractId,
            invoiceId: invoice.id,
          },
        });
      }

      // 6. If marked as paid, create a payment record
      if (initialStatus === "Paid" && chosenPaymentDate) {
        await tx.payment.create({
          data: {
            invoiceId: invoice.id,
            amount: total,
            paymentDate: chosenPaymentDate,
            paymentMethod: options?.paymentMethod || data.paymentMethod || "BankTransfer",
            notes: "Recorded on invoice upload",
          },
        });
      }

      const paid = initialStatus === "Paid" ? total : 0;
      const paymentCalc = calculateInvoicePaymentStatus(
        invoice.total,
        paid,
        invoice.dueDate,
        invoice.status
      );

      return {
        ...invoice,
        amountPaid: paymentCalc.amountPaid,
        remainingBalance: paymentCalc.remainingBalance,
        computedStatus: paymentCalc.status,
      };
    };
    return options?.transaction ? save(options.transaction) : invoiceTransaction(save);
  }

  /**
   * Attaches or replaces a PDF document for an existing invoice
   */
  static async attachInvoicePdf(
    invoiceId: string,
    file: { buffer: Buffer; fileName: string; mimeType: string }
  ) {
    return invoiceTransaction(async ({ tx, trackFile }) => {
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: invoiceInclude });
      if (!isDraft(invoice) || invoice.isArchived) throw new Error("Only an active draft can have its PDF replaced.");
      const fileName = file.fileName || `${invoice.invoiceNumber}.pdf`;
      const uploaded = await StorageService.uploadFile(file.buffer, fileName, file.mimeType, `invoices/${invoiceId}/${crypto.randomUUID()}`);
      trackFile(uploaded.storagePath);
      if (uploaded.mimeType !== "application/pdf") throw new Error("Choose a PDF file.");
      if (invoice.pdfUrl) {
        await tx.document.updateMany({ where: { invoiceId, type: "Invoice", fileUrl: invoice.pdfUrl }, data: { isArchived: true } });
      }
      await tx.invoice.update({
        where: { id: invoiceId },
        data: { pdfUrl: uploaded.fileUrl },
      });

      await tx.document.create({
        data: {
          name: fileName,
          type: "Invoice",
          fileUrl: uploaded.fileUrl,
          storagePath: uploaded.storagePath,
          fileSize: uploaded.fileSize,
          mimeType: uploaded.mimeType,
          clientId: invoice.clientId,
          contractId: invoice.contractId,
          invoiceId: invoice.id,
        },
      });
      return uploaded.fileUrl;
    });
  }

  /**
   * Attaches or links an existing invoice to a contract
   */
  static async attachToContract(invoiceId: string, contractId: string | null) {
    const updated = await db.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: invoiceInclude });
      if (!isDraft(invoice) || invoice.isArchived) throw new Error("Only an active draft can be linked to a different contract.");
      if (contractId !== invoice.contractId && (invoice.installmentSlot || invoice.advanceInvoiceId ||
          await tx.contractPaymentRequest.findFirst({ where: { invoiceId, status: { not: "Cancelled" } }, select: { id: true } }))) {
        throw new Error("Choose an unallocated draft before changing the linked contract.");
      }
      if (contractId) {
        const contract = await tx.contract.findFirst({ where: { id: contractId, clientId: invoice.clientId, isArchived: false } });
        if (!contract || (contract.issuerId && invoice.issuerId && contract.issuerId !== invoice.issuerId)) {
          throw new Error("Choose a contract belonging to the invoice's client and legal issuer.");
        }
      }
      const inv = await tx.invoice.update({
        where: { id: invoiceId },
        data: { contractId: contractId || null },
        include: {
          client: true,
          contract: true,
          items: true,
          payments: {
            orderBy: { paymentDate: "desc" },
          },
          documents: {
            orderBy: { uploadedAt: "desc" },
          },
        },
      });

      // Also update any attached Document records for this invoice to point to the contract
      await tx.document.updateMany({ where: { invoiceId }, data: { contractId } });

      return inv;
    });

    const paid = updated.payments.reduce((sum, p) => sum + p.amount, 0);
    const paymentCalc = calculateInvoicePaymentStatus(
      updated.total,
      paid,
      updated.dueDate,
      updated.status
    );

    return {
      ...updated,
      amountPaid: paymentCalc.amountPaid,
      remainingBalance: paymentCalc.remainingBalance,
      computedStatus: paymentCalc.status,
    };
  }

  /**
   * Updates or sets the payment date ("got paid at") for an existing invoice.
   * Also synchronizes the invoice's payments ledger so reports and dashboard reflect the correct cash flow date.
   */
  static async updatePaymentDate(invoiceId: string, paymentDateInput: string | Date) {
    return invoiceTransaction(async ({ tx }) => {
      const invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: { payments: { orderBy: { paymentDate: "desc" } } },
      });

      if (!invoice) throw new Error("Invoice not found");
      if (invoice.billingMode === "AdvancePayment") throw new Error("Review the linked contractual advance before changing its reconciled receipt.");
      if (invoice.isArchived || ["Draft", "Cancelled", "Superseded"].includes(invoice.status) || invoice.kind !== "Invoice" || !invoice.payments.length) {
        throw new Error("Choose an issued invoice with a recorded payment.");
      }

      await PaymentService.updatePaymentDate(invoice.payments[0].id, paymentDateInput, tx);

      const updated = await tx.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: {
          client: true,
          contract: true,
          payments: { orderBy: { paymentDate: "desc" } },
          items: true,
        },
      });

      const paid = updated.payments.reduce((sum, p) => sum + p.amount, 0);
      const paymentCalc = calculateInvoicePaymentStatus(
        updated.total,
        paid,
        updated.dueDate,
        updated.status
      );

      return {
        ...updated,
        amountPaid: paymentCalc.amountPaid,
        remainingBalance: paymentCalc.remainingBalance,
        computedStatus: paymentCalc.status,
      };
    });
  }

  static async createInvoice(data: InvoiceInput, options?: { transaction?: InvoiceTransaction }) {
    const create = async (transaction: InvoiceTransaction) => {
      const { tx } = transaction;
      const parties = await resolveInvoiceContext(tx, data);
      const { client, contract, issuer } = parties;
      const defaults = effectiveBilling({ ...parties, invoice: { ...data, vatTreatment: resolveVatTreatment(data.vatTreatment, data.vatNotice) as InvoiceInput["vatTreatment"] } });
      const issueDate = new Date(data.issueDate);
      const dueDate = new Date(data.dueDate ?? addBillingDays(dateKey(issueDate), defaults.paymentTerms.value ?? 30));
      const baseNumber = data.invoiceNumber || formatInvoiceNumber(client.companyName, issueDate);
      let invoiceNumber = baseNumber;
      if (data.invoiceNumber) {
        await requireAvailableReference(tx, invoiceNumber);
      } else {
        const matches = await reservedReferences(tx, baseNumber, { prefix: true });
        const usedNumbers = new Set(matches.map((match) => match.invoiceNumber));
        for (let suffix = 2; usedNumbers.has(invoiceNumber); suffix++) invoiceNumber = baseNumber + "-" + suffix;
      }
      const legal = legalFields(data);
      if (data.advanceInvoiceId) throw new Error("Choose an existing completed-service draft before linking an advance for final reconciliation.");
      if (data.installmentSlot && data.billingMode == null && !data.serviceDate) {
        legal.billingMode = readRecurringTerms(contract?.recurringInvoiceTerms)?.billingMode ?? null;
      }
      legal.vatTreatment ??= defaults.vatTreatment.value;
      if (legal.vatTreatment === "Exempt") legal.vatNotice ??= defaults.vatNotice.value;
      legal.paymentMethod = data.paymentMethod ?? defaults.paymentMethod.value;
      legal.earlyDiscount = data.earlyDiscount ?? defaults.earlyDiscount.value;
      if (!contract?.latePenaltyBasis && defaults.latePenaltyRate.source === "client") legal.latePenaltyRate ??= defaults.latePenaltyRate.value;
      legal.operationType ??= defaults.operationType.value;
      const { items, totals } = prepareItems(data.items.map((item, index) => index === 0 && !item.description && defaults.description.value
        ? { ...item, description: defaults.description.value } : item), legal.vatTreatment, defaults.taxRate.value);
      const invoice = await tx.invoice.create({
        data: {
          clientId: client.id, contractId: contract?.id, issuerId: issuer?.id,
          invoiceNumber, draftReference: invoiceNumber, source: "Generated", issueDate, dueDate,
          currency: defaults.currency.value ?? "EUR", ...totals, ...legal, status: "Draft",
          notes: data.notes === undefined ? defaults.notes.value : data.notes, showUnitPrice: defaults.showUnitPrice.value ?? true,
          items: { create: items },
        },
        include: invoiceInclude,
      });
      return this.saveDraftDocument(invoice, transaction);
    };
    return options?.transaction ? create(options.transaction) : invoiceTransaction(create);
  }

  static async prepareInstallment(input: { contractId: string; periodDay: string; slot: number;
    changes?: Partial<Pick<InvoiceInput, "issueDate" | "notes" | "serviceDate" | "serviceApprovalEvidence">>;
    additionalItems?: InvoiceInput["items"] }, transaction?: InvoiceTransaction) {
    const prepare = async (context: InvoiceTransaction) => {
      const { tx } = context;
      const contract = await tx.contract.findUniqueOrThrow({ where: { id: input.contractId } });
      const plan = await installmentPlan(tx, contract, input.periodDay);
      const slot = plan?.installments.find(({ slot }) => slot === input.slot);
      if (!plan || plan.outsideContract || !slot || slot.remaining <= 0 ||
          slot.date < dateKey(contract.startDate) || Boolean(contract.endDate && slot.date > dateKey(contract.endDate))) {
        throw new Error("Choose an open contractual installment within the contract dates.");
      }
      const where = { contractId: contract.id, isArchived: false, status: "Draft",
        billingPeriodStart: new Date(plan.start), installmentSlot: slot.slot };
      const existing = await tx.invoice.findFirst({ where, include: invoiceInclude });
      if (existing) {
        if (input.additionalItems?.length || input.changes) throw new Error("Choose the existing installment draft and apply the changes with update_invoice.");
        return existing;
      }
      const request = await tx.contractPaymentRequest.findUnique({
        where: { activeInstallmentKey: installmentKey(contract.id, plan.start, slot.slot) },
        select: { reference: true, invoice: { select: { issuedAt: true } } },
      });
      if (request && !request.invoice.issuedAt) throw new BillFlowActionError(`Review the draft linked to payment request ${request.reference} for this installment.`);
      const historicalDraft = await tx.invoice.findFirst({ where: {
        ...where, installmentSlot: null, OR: [{ items: { none: {} } }, { items: { some: { billingCategory: null } } }],
      }, select: { invoiceNumber: true } });
      if (historicalDraft) throw new Error(`Choose existing draft ${historicalDraft.invoiceNumber} and classify its installment before preparing another one.`);
      return this.createInvoice(InvoiceSchema.parse({
        ...input.changes, contractId: contract.id, clientId: contract.clientId,
        issueDate: input.changes?.issueDate ?? frenchDate(), billingMode: input.changes?.serviceDate ? "Completed" : plan.terms.billingMode,
        billingPeriodStart: plan.start, billingPeriodEnd: plan.end, installmentSlot: slot.slot, operationType: "Services",
        items: [{ description: `${contract.title} — échéance ${slot.slot} (${plan.start} – ${plan.end})`, quantity: 1,
          unitPrice: slot.remaining, billingCategory: "Installment" }, ...input.additionalItems ?? []],
      }), { transaction: context });
    };
    return transaction ? prepare(transaction) : invoiceTransaction(prepare);
  }

  private static async saveDraftDocument(invoice: Parameters<typeof prepareInvoiceDocument>[1], transaction: InvoiceTransaction) {
    const { data } = await prepareInvoiceDocument(transaction.tx, invoice);
    const { fileUrl } = await persistInvoicePdf(invoice, data, transaction);
    return transaction.tx.invoice.update({ where: { id: invoice.id }, data: { pdfUrl: fileUrl }, include: invoiceInclude });
  }

  static async previewDraft(id: string) {
    // Preview reads can run alongside SQLite writers. Issuance revalidates in its write transaction.
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id }, include: invoiceInclude });
    if (!isDraft(invoice) || invoice.isArchived) throw new Error("Choose an active draft. Use the historical audit for issued invoices.");
    const { findings, nextInvoiceNumber } = await prepareInvoiceDocument(db, invoice, frenchDate());
    return { invoice, findings, nextInvoiceNumber };
  }

  static async draftFindings(id: string) {
    return (await this.previewDraft(id)).findings;
  }

  static async updateDraft(id: string, patch: Partial<InvoiceInput>, transaction?: InvoiceTransaction, actor?: ConfigurationActor) {
    const update = async (context: InvoiceTransaction) => {
      const { tx } = context;
      const current = await tx.invoice.findUnique({ where: { id }, include: invoiceInclude });
      const delivery = current && await tx.mcpOperation.findUnique({ where: { id: operationId("send_invoice", id) } });
      if (delivery) throw new BillFlowActionError("This invoice has been emailed or its delivery is being checked. Review its original and delivery record.");
      if (!current || current.isArchived || !isDraft(current)) throw new Error("Choose an active draft invoice without recorded payments.");
      if (patch.invoiceNumber && patch.invoiceNumber !== current.invoiceNumber) await requireAvailableReference(tx, patch.invoiceNumber, id);
      const parties = await resolveInvoiceContext(tx, {
        clientId: patch.clientId ?? current.clientId,
        contractId: patch.contractId === undefined ? current.contractId : patch.contractId,
        issuerId: patch.issuerId === null ? undefined : patch.issuerId ?? current.issuerId ?? undefined,
      });
      const { client, contract, issuer } = parties;
      const defaults = effectiveBilling(parties);
      const deadlineDays = defaults.paymentTerms.value ?? 30;
      const resetDue = patch.issueDate && patch.dueDate === undefined && dateKey(patch.issueDate) !== dateKey(current.issueDate) &&
        dateKey(current.dueDate) === addBillingDays(dateKey(current.issueDate), deadlineDays);
      const data = InvoiceSchema.parse({
        ...current,
        issueDate: current.issueDate.toISOString(), dueDate: current.dueDate.toISOString(),
        billingPeriodStart: current.billingPeriodStart?.toISOString() ?? null, billingPeriodEnd: current.billingPeriodEnd?.toISOString() ?? null,
        serviceDate: current.serviceDate?.toISOString() ?? null, advancePaymentDate: current.advancePaymentDate?.toISOString() ?? null,
        items: current.items.map((item) => ({ ...item, performanceDate: item.performanceDate?.toISOString() ?? null })),
        ...patch,
        ...(resetDue && { dueDate: addBillingDays(dateKey(patch.issueDate), deadlineDays) }),
      });
      const legal = legalFields(data);
      const request = await tx.contractPaymentRequest.findFirst({ where: { invoiceId: id, status: { not: "Cancelled" } }, include: { receipts: requestReceipts } });
      if (request && (current.clientId !== client.id || current.contractId !== (contract?.id ?? null) ||
          current.installmentSlot !== legal.installmentSlot || dateKey(current.billingPeriodStart) !== dateKey(legal.billingPeriodStart) ||
          dateKey(current.billingPeriodEnd) !== dateKey(legal.billingPeriodEnd))) {
        throw new Error("Choose the original contract, billing period and installment on this linked payment request.");
      }
      const lastReceipt = request?.receipts.at(-1);
      if (lastReceipt && (legal.billingMode !== "AdvancePayment" || dateKey(legal.advancePaymentDate) !== dateKey(lastReceipt.receivedOn))) {
        throw new Error("Choose the received advance mode and retain the recorded receipt date on this draft.");
      }
      legal.vatTreatment ??= defaults.vatTreatment.value;
      if (legal.vatTreatment === "Exempt") legal.vatNotice ??= defaults.vatNotice.value;
      const replaceItems = patch.items !== undefined || (current.items.length > 0 &&
        (patch.vatTreatment !== undefined || patch.vatNotice !== undefined) && current.vatTreatment !== legal.vatTreatment);
      const replacement = replaceItems ? prepareItems(data.items, legal.vatTreatment, defaults.taxRate.value) : null;
      const advance = legal.advanceInvoiceId && await tx.invoice.findUniqueOrThrow({ where: { id: legal.advanceInvoiceId } });
      const calculated = replacement?.totals ?? { ...calculateInvoiceTotals(current.items), taxRate: current.taxRate };
      const totals = advance ? { ...calculated, subtotal: roundMoney(calculated.subtotal - advance.subtotal),
        taxAmount: roundMoney(calculated.taxAmount - advance.taxAmount), total: roundMoney(calculated.total - advance.total) } : calculated;
      const invoice = await tx.invoice.update({
        where: { id },
        data: {
          clientId: data.clientId, contractId: data.contractId || null, issuerId: issuer?.id ?? null,
          invoiceNumber: data.invoiceNumber, draftReference: data.invoiceNumber, ...legal,
          issueDate: new Date(data.issueDate), dueDate: data.dueDate ? new Date(data.dueDate) : current.dueDate, currency: data.currency,
          notes: data.notes ?? null, showUnitPrice: data.showUnitPrice,
          ...((replacement || advance || current.advanceInvoiceId) && totals),
          ...(replacement && { items: { deleteMany: {}, create: replacement.items } }),
        },
        include: invoiceInclude,
      });
      if (actor && invoice.invoiceNumber !== current.invoiceNumber) {
        await auditConfiguration(tx, actor, "rename_invoice_draft", id,
          { invoiceNumber: current.invoiceNumber }, { invoiceNumber: invoice.invoiceNumber });
      }
      return this.saveDraftDocument(invoice, context);
    };
    return transaction ? update(transaction) : invoiceTransaction(update);
  }

  static async updateInvoiceStatus(id: string, newStatus: string) {
    if (newStatus === "Issued") return InvoiceIssuanceService.issue(id);
    return db.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id } });
      if (invoice.isArchived || newStatus !== "Sent" || invoice.status !== "Issued" || !invoice.issuedAt) {
        throw new Error("Use issuance, delivery, payment or a linked correction to change the invoice lifecycle.");
      }
      return tx.invoice.update({ where: { id }, data: { status: "Sent", sentAt: new Date() } });
    });
  }

  static async regeneratePdf(invoiceId: string, transaction?: InvoiceTransaction) {
    const invoice = await this.updateDraft(invoiceId, {}, transaction);
    return invoice.pdfUrl;
  }

  static async previewInvoiceDeletion(scope: DeletionScope, tx: Prisma.TransactionClient = db) {
    const filter = "invoiceId" in scope ? { id: scope.invoiceId } : { isArchived: false, status: { in: [...new Set(scope.statuses)].sort() } };
    const records = (await tx.invoice.findMany({ where: filter, select: trashSelect, orderBy: { id: "asc" } })).map(describeDeletion);
    if ("invoiceId" in scope && !records.length) throw new BillFlowActionError("Choose an existing invoice.");
    return { invoices: records, previewToken: requestHash([filter, records]) };
  }

  static async deleteInvoices(scope: DeletionScope, approval: { previewToken: string; cancelUnpaidRequests: boolean },
    actor: ConfigurationActor, transaction?: InvoiceTransaction) {
    const remove = async (context: InvoiceTransaction) => {
      const preview = await this.previewInvoiceDeletion(scope, context.tx);
      if (preview.previewToken !== approval.previewToken) {
        throw new BillFlowActionError("The invoices or payment requests changed. Review a new deletion preview before confirming.");
      }
      const blocked = preview.invoices.filter(({ blocker }) => blocker);
      if ("invoiceId" in scope && blocked.length) throw new BillFlowActionError(blocked[0].blocker!);
      const eligible = preview.invoices.filter(({ blocker }) => !blocker);
      if (!approval.cancelUnpaidRequests && eligible.some(({ cancelPaymentRequest }) => cancelPaymentRequest)) {
        throw new BillFlowActionError("Approve cancellation of the linked unpaid payment requests to move these invoices to Trash.");
      }
      const moved = [];
      for (const invoice of eligible) {
        const paymentRequest = invoice.cancelPaymentRequest
          ? paymentRequestSummary(await cancelContractPaymentRequest(invoice.paymentRequest!.id, actor, context)) : null;
        await this.setInvoiceTrash(invoice.id, true, actor, context);
        moved.push({ ...invoice, paymentRequest });
      }
      return { moved, blocked };
    };
    return transaction ? remove(transaction) : invoiceTransaction(remove);
  }

  static async setInvoiceTrash(id: string, inTrash: boolean, actor: ConfigurationActor, transaction?: InvoiceTransaction, restoreReference?: string) {
    const change = async (context: InvoiceTransaction) => {
      const { tx } = context;
      const invoice = await tx.invoice.findUnique({ where: { id }, select: trashSelect });
      if (!invoice) throw new BillFlowActionError("Choose an existing invoice.");
      if (!inTrash && invoice.status !== "Cancelled" && !isDraft(invoice)) {
        throw new BillFlowActionError("Choose an unissued draft or a cancelled invoice.");
      }
      if (invoice.isArchived === inTrash) return invoice;
      if (restoreReference && (inTrash || !isDraft(invoice))) throw new BillFlowActionError("Only an unissued draft can be renamed during restoration.");
      if (inTrash) {
        const { blocker, cancelPaymentRequest } = describeDeletion(invoice);
        if (blocker) throw new BillFlowActionError(blocker);
        if (cancelPaymentRequest) throw new BillFlowActionError("Preview this draft’s deletion and approve cancellation of the linked contractual payment request.");
      }
      if (!inTrash && isDraft(invoice) && invoice.contractId && invoice.installmentSlot && invoice.billingPeriodStart &&
          await tx.invoice.findFirst({ where: { id: { not: id }, status: "Draft", isArchived: false,
            contractId: invoice.contractId, installmentSlot: invoice.installmentSlot, billingPeriodStart: invoice.billingPeriodStart },
          select: { id: true } })) {
        throw new BillFlowActionError("An active draft already exists for this installment. Review it before restoring this draft.");
      }
      const nextReference = restoreReference ?? invoice.invoiceNumber;
      if (!inTrash && isDraft(invoice)) await requireAvailableReference(tx, nextReference, id);
      const renamed = nextReference !== invoice.invoiceNumber;
      const updated = await tx.invoice.update({ where: { id }, include: invoiceInclude,
        data: { isArchived: inTrash, ...(renamed && { invoiceNumber: nextReference, draftReference: nextReference }) } });
      if (renamed) await this.saveDraftDocument(updated, context);
      await auditConfiguration(tx, actor, inTrash ? "move_invoice_to_trash" : "restore_invoice", id,
        { isArchived: invoice.isArchived, invoiceNumber: invoice.invoiceNumber }, { isArchived: inTrash, invoiceNumber: nextReference });
      return { ...invoice, invoiceNumber: nextReference, isArchived: inTrash };
    };
    return transaction ? change(transaction) : invoiceTransaction(change);
  }
}
