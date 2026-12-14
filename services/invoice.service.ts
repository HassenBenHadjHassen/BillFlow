import db from "@/lib/db";
import { InvoiceSchema, type InvoiceInput, type SaveInvoiceInput } from "@/schemas";
import { calculateInvoiceTotals, calculateInvoicePaymentStatus, calculateItemTotal, roundMoney } from "@/lib/financial";
import { formatInvoiceNumber, INVOICE_TAX_RATE } from "@/lib/invoice";
import { resolveVatTreatment } from "@/lib/invoice-compliance";
import { operationId } from "@/lib/mcp/mutations";
import { InvoiceIssuanceService } from "./invoice-issuance.service";
import { invoiceInclude, invoiceTransaction, isDraft, itemOrder, persistInvoicePdf, prepareInvoiceDocument, resolveDraftIssuer, type InvoiceTransaction } from "./invoice-record";
import { StorageService } from "./storage.service";

function prepareItems(input: InvoiceInput["items"], treatment?: string | null, defaultRate?: number | null) {
  const items = input.map((item, position) => ({
    ...item, position, taxRate: treatment === "Standard" ? item.taxRate ?? defaultRate ?? INVOICE_TAX_RATE : INVOICE_TAX_RATE,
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
  }) {
    const where: {
      isArchived?: boolean;
      clientId?: string;
      contractId?: string;
      status?: string;
    } = {
      isArchived: filters?.showArchived ? undefined : false,
    };

    if (filters?.clientId) where.clientId = filters.clientId;
    if (filters?.contractId) where.contractId = filters.contractId;
    if (filters?.status && filters.status !== "ALL") where.status = filters.status;

    const invoices = await db.invoice.findMany({
      where,
      orderBy: { issueDate: "desc" },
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
    options?: { markAsPaid?: boolean; paymentDate?: string; paymentMethod?: string }
  ) {
    const issueDate = new Date(data.issueDate);
    const dueDate = new Date(data.dueDate);
    const subtotal = roundMoney(data.subtotal);
    const taxRate = data.taxRate ?? INVOICE_TAX_RATE;
    const taxAmount = roundMoney(data.taxAmount ?? 0);
    const total = roundMoney(data.total);
    if (!Number.isFinite(issueDate.getTime()) || !Number.isFinite(dueDate.getTime()) || dueDate < issueDate ||
        total !== roundMoney(subtotal + taxAmount)) throw new Error("Review the original dates and invoice totals before importing.");

    return invoiceTransaction(async ({ tx, trackFile }) => {
      // 1. Check if invoice number is unique
      const existing = await tx.invoice.findUnique({
        where: { invoiceNumber: data.invoiceNumber },
      });
      if (existing) {
        throw new Error(`An invoice with number '${data.invoiceNumber}' already exists.`);
      }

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
      if (initialStatus === "Paid" && (!chosenPaymentDate || !Number.isFinite(chosenPaymentDate.getTime()))) {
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

      // 7. If linked to a contract with recurring billing, advance the next invoice date
      if (invoice.contractId) {
        const recurring = await tx.recurringBilling.findUnique({
          where: { contractId: invoice.contractId },
        });
        if (recurring && recurring.active) {
          const nextDate = new Date(recurring.nextInvoiceDate);
          if (recurring.frequency === "Monthly") {
            nextDate.setMonth(nextDate.getMonth() + 1);
          } else if (recurring.frequency === "Quarterly") {
            nextDate.setMonth(nextDate.getMonth() + 3);
          } else if (recurring.frequency === "Yearly") {
            nextDate.setFullYear(nextDate.getFullYear() + 1);
          }
          await tx.recurringBilling.update({
            where: { id: recurring.id },
            data: {
              lastInvoiceDate: issueDate,
              nextInvoiceDate: nextDate,
            },
          });
        }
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
    });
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
    const paymentDate = new Date(paymentDateInput);
    if (isNaN(paymentDate.getTime())) {
      throw new Error("Invalid payment date");
    }

    return db.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: { payments: { orderBy: { paymentDate: "desc" } } },
      });

      if (!invoice) throw new Error("Invoice not found");
      if (["Draft", "Cancelled", "Superseded"].includes(invoice.status) || invoice.kind !== "Invoice" || !invoice.payments.length) {
        throw new Error("Choose an issued invoice with a recorded payment.");
      }

      // 1. If invoice has payments, update the latest payment's date
      await tx.payment.update({ where: { id: invoice.payments[0].id }, data: { paymentDate } });

      // 2. Update invoice's paymentDate and ensure status is Paid
      const updated = await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          paymentDate,
        },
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
      const client = await tx.client.findFirst({ where: { id: data.clientId, isArchived: false } });
      if (!client) throw new Error("Choose an active client.");
      const contract = data.contractId ? await tx.contract.findFirst({ where: { id: data.contractId, clientId: client.id, isArchived: false } }) : null;
      if (data.contractId && !contract) throw new Error("Choose an active contract belonging to this client.");
      const issuer = await resolveDraftIssuer(tx, data.issuerId, contract, client, data.issuerId !== null);
      const issueDate = new Date(data.issueDate);
      const settings = !data.dueDate && !contract ? await tx.companySettings.findFirst({ orderBy: { id: "asc" },
        select: { defaultPaymentTerms: true } }) : null;
      const dueDate = new Date(data.dueDate ?? issueDate);
      if (!data.dueDate) {
        const terms = contract?.paymentTerms ?? settings?.defaultPaymentTerms;
        if (terms == null) throw new Error("Choose a due date or configure payment terms before creating the draft.");
        dueDate.setUTCDate(dueDate.getUTCDate() + terms);
      }
      const baseNumber = data.invoiceNumber || formatInvoiceNumber(client.companyName, issueDate);
      let invoiceNumber = baseNumber;
      const matches = await tx.invoice.findMany({ where: { invoiceNumber: { startsWith: baseNumber } }, select: { invoiceNumber: true } });
      const usedNumbers = new Set(matches.map((match) => match.invoiceNumber));
      if (data.invoiceNumber && usedNumbers.has(invoiceNumber)) throw new Error("An invoice with this reference already exists.");
      for (let suffix = 2; usedNumbers.has(invoiceNumber); suffix++) invoiceNumber = baseNumber + "-" + suffix;
      const legal = legalFields(data);
      legal.vatTreatment ??= contract?.vatTreatment ?? issuer?.defaultVatTreatment ?? null;
      const { items, totals } = prepareItems(data.items, legal.vatTreatment, contract?.invoiceTaxRate);
      const invoice = await tx.invoice.create({
        data: {
          clientId: client.id, contractId: contract?.id, issuerId: issuer?.id,
          invoiceNumber, draftReference: invoiceNumber, source: "Generated", issueDate, dueDate,
          currency: data.currency ?? contract?.currency ?? issuer?.defaultCurrency ?? "EUR", ...totals, ...legal, status: "Draft",
          notes: data.notes ?? null, showUnitPrice: data.showUnitPrice, items: { create: items },
        },
        include: invoiceInclude,
      });
      return this.saveDraftDocument(invoice, transaction);
    };
    return options?.transaction ? create(options.transaction) : invoiceTransaction(create);
  }

  private static async saveDraftDocument(invoice: Parameters<typeof prepareInvoiceDocument>[1], transaction: InvoiceTransaction) {
    const { data } = await prepareInvoiceDocument(transaction.tx, invoice);
    const { fileUrl } = await persistInvoicePdf(invoice, data, transaction);
    return transaction.tx.invoice.update({ where: { id: invoice.id }, data: { pdfUrl: fileUrl }, include: invoiceInclude });
  }

  static async draftFindings(id: string) {
    return db.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id }, include: invoiceInclude });
      if (!isDraft(invoice)) throw new Error("Choose a draft. Use the historical audit for issued invoices.");
      return (await prepareInvoiceDocument(tx, invoice)).findings;
    });
  }

  static async updateDraft(id: string, patch: Partial<InvoiceInput>, transaction?: InvoiceTransaction) {
    const update = async (context: InvoiceTransaction) => {
      const { tx } = context;
      const current = await tx.invoice.findUnique({ where: { id }, include: invoiceInclude });
      if (!current || current.isArchived || !isDraft(current)) throw new Error("Choose an active draft invoice without recorded payments.");
      const delivery = await tx.mcpOperation.findUnique({ where: { id: operationId("send_invoice", id) } });
      if (delivery) throw new Error("Review attempted delivery of this draft before editing it.");
      const data = InvoiceSchema.parse({
        ...current,
        issueDate: current.issueDate.toISOString(), dueDate: current.dueDate.toISOString(),
        billingPeriodStart: current.billingPeriodStart?.toISOString() ?? null, billingPeriodEnd: current.billingPeriodEnd?.toISOString() ?? null,
        serviceDate: current.serviceDate?.toISOString() ?? null, advancePaymentDate: current.advancePaymentDate?.toISOString() ?? null,
        items: current.items,
        ...patch,
      });
      const client = await tx.client.findFirst({ where: { id: data.clientId, isArchived: false } });
      if (!client) throw new Error("Choose an active client.");
      const contract = data.contractId ? await tx.contract.findFirst({ where: { id: data.contractId, clientId: client.id, isArchived: false } }) : null;
      if (data.contractId && !contract) throw new Error("Choose an active contract belonging to this client.");
      const issuer = await resolveDraftIssuer(tx, data.issuerId, contract, client, false);
      const legal = legalFields(data);
      legal.vatTreatment ??= contract?.vatTreatment ?? issuer?.defaultVatTreatment ?? null;
      const replaceItems = patch.items !== undefined || (current.items.length > 0 &&
        (patch.vatTreatment !== undefined || patch.vatNotice !== undefined) && current.vatTreatment !== legal.vatTreatment);
      const replacement = replaceItems ? prepareItems(data.items, legal.vatTreatment, contract?.invoiceTaxRate) : null;
      const invoice = await tx.invoice.update({
        where: { id },
        data: {
          clientId: data.clientId, contractId: data.contractId || null, issuerId: issuer?.id ?? null,
          invoiceNumber: data.invoiceNumber, draftReference: data.invoiceNumber, ...legal,
          issueDate: new Date(data.issueDate), dueDate: data.dueDate ? new Date(data.dueDate) : current.dueDate, currency: data.currency,
          notes: data.notes ?? null, showUnitPrice: data.showUnitPrice,
          ...(replacement && { ...replacement.totals, items: { deleteMany: {}, create: replacement.items } }),
        },
        include: invoiceInclude,
      });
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

  static async archiveInvoice(id: string) {
    return db.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUniqueOrThrow({ where: { id }, include: invoiceInclude });
      if (!isDraft(invoice)) throw new Error("Only drafts can be archived. Use the correction workflow for issued invoices.");
      return tx.invoice.update({ where: { id }, data: { isArchived: true } });
    });
  }
}
