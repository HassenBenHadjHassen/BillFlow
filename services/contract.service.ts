import db from "@/lib/db";
import { Prisma } from "@prisma/client";
import { readRecurringTerms, RecurringTermsSchema } from "@/lib/contract-billing";
import { revenueInvoices } from "@/lib/invoice-accounting";
import { ContractInput, RenewContractInput } from "@/schemas";
import { roundMoney } from "@/lib/financial";
import { differenceInCalendarDays } from "date-fns";
import { StorageService } from "./storage.service";

export interface ContractExpirationInfo {
  isExpiringSoon: boolean;
  isExpired: boolean;
  daysRemaining: number | null;
  label: string;
}

export class ContractService {
  static getExpirationInfo(endDate: Date | null, status: string): ContractExpirationInfo {
    if (status === "Terminated") {
      return { isExpiringSoon: false, isExpired: false, daysRemaining: null, label: "Terminated" };
    }
    if (status === "Draft") {
      return { isExpiringSoon: false, isExpired: false, daysRemaining: null, label: "Draft" };
    }
    if (!endDate) {
      return { isExpiringSoon: false, isExpired: false, daysRemaining: null, label: "No expiration date" };
    }

    const today = new Date();
    const days = differenceInCalendarDays(new Date(endDate), today);

    if (days < 0) {
      return {
        isExpiringSoon: false,
        isExpired: true,
        daysRemaining: days,
        label: `Expired ${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ago`,
      };
    }

    if (days === 0) {
      return {
        isExpiringSoon: true,
        isExpired: false,
        daysRemaining: 0,
        label: "Expires today",
      };
    }

    if (days <= 30) {
      return {
        isExpiringSoon: true,
        isExpired: false,
        daysRemaining: days,
        label: `Expires in ${days} day${days === 1 ? "" : "s"}`,
      };
    }

    return {
      isExpiringSoon: false,
      isExpired: false,
      daysRemaining: days,
      label: `Active (${days} days remaining)`,
    };
  }

  static async getContracts(clientId?: string, status?: string) {
    const where: { isArchived: boolean; clientId?: string; status?: string } = {
      isArchived: false,
    };
    if (clientId) where.clientId = clientId;
    if (status && status !== "ALL") where.status = status;

    const contracts = await db.contract.findMany({
      where,
      orderBy: { startDate: "desc" },
      include: {
        client: true,
        recurringBilling: true,
        invoices: {
          where: revenueInvoices,
          select: { id: true, total: true, status: true, payments: { select: { amount: true } } },
        },
      },
    });

    return contracts.map((c) => {
      let totalInvoiced = 0;
      let totalPaid = 0;

      for (const inv of c.invoices) {
        if (inv.status !== "Cancelled") {
          totalInvoiced += inv.total;
          totalPaid += inv.payments.reduce((s, p) => s + p.amount, 0);
        }
      }

      const expiration = this.getExpirationInfo(c.endDate, c.status);
      return {
        ...c,
        billingFrequency: c.billingFrequency as any,
        status: c.status as any,
        totalInvoiced: roundMoney(totalInvoiced),
        totalPaid: roundMoney(totalPaid),
        outstandingAmount: Math.max(0, roundMoney(totalInvoiced - totalPaid)),
        expiration,
      };
    });
  }

  static async getContractById(id: string) {
    const contract = await db.contract.findUnique({
      where: { id },
      include: {
        client: true,
        previousContract: true,
        renewals: true,
        recurringBilling: true,
        invoices: {
          where: { isArchived: false },
          orderBy: { issueDate: "desc" },
          include: { payments: true },
        },
        documents: {
          where: { isArchived: false },
          orderBy: { uploadedAt: "desc" },
        },
      },
    });

    if (!contract) return null;

    let totalInvoiced = 0;
    let totalPaid = 0;

    const enrichedInvoices = contract.invoices.map((inv) => {
      const paid = inv.payments.reduce((s, p) => s + p.amount, 0);
      if (!inv.correctionRootId && !["Draft", "Cancelled"].includes(inv.status)) {
        totalInvoiced += inv.total;
        totalPaid += paid;
      }
      return {
        ...inv,
        amountPaid: roundMoney(paid),
        remainingBalance: inv.status === "Superseded" ? 0 : Math.max(0, roundMoney(inv.total - paid)),
      };
    });

    totalInvoiced = roundMoney(totalInvoiced);
    totalPaid = roundMoney(totalPaid);
    const outstandingAmount = Math.max(0, roundMoney(totalInvoiced - totalPaid));
    const expiration = this.getExpirationInfo(contract.endDate, contract.status);

    return {
      ...contract,
      invoices: enrichedInvoices,
      totalInvoiced,
      totalPaid,
      outstandingAmount,
      expiration,
    };
  }

  static async createContract(
    data: ContractInput,
    file?: { buffer: Buffer; fileName: string; mimeType: string } | null,
    transaction?: Prisma.TransactionClient,
  ) {
    if (data.recurringInvoiceTerms) throw new Error("Choose the saved contract’s reviewed invoice terms to configure installments.");
    const startDate = new Date(data.startDate);
    const endDate = data.endDate ? new Date(data.endDate) : null;
    const renewalDate = data.renewalDate ? new Date(data.renewalDate) : null;
    const signedDate = data.signedDate ? new Date(data.signedDate) : null;

    let fileUrl = data.fileUrl || null;
    let storagePath: string | null = null;
    let fileSize = 0;
    let fileName = "";

    if (file && file.buffer && file.buffer.length > 0) {
      fileName = file.fileName || `Contract_${data.contractNumber}.pdf`;
      const uploaded = await StorageService.uploadFile(
        file.buffer,
        fileName,
        file.mimeType || "application/pdf",
        "contracts"
      );
      fileUrl = uploaded.fileUrl;
      storagePath = uploaded.storagePath;
      fileSize = uploaded.fileSize;
    }

    const create = async (tx: Prisma.TransactionClient) => {
      if (!await tx.client.findFirst({ where: { id: data.clientId, isArchived: false }, select: { id: true } })) {
        throw new Error("Choose an active client.");
      }
      if (data.issuerId && !await tx.invoiceIssuer.findFirst({ where: { id: data.issuerId, isArchived: false }, select: { id: true } })) {
        throw new Error("Choose an active legal issuer.");
      }
      if (![startDate, endDate, renewalDate, signedDate].every((date) => !date || Number.isFinite(date.getTime())) ||
          (endDate && endDate < startDate)) throw new Error("Choose valid contract dates in order.");
      const contract = await tx.contract.create({
        data: {
          clientId: data.clientId,
          title: data.title,
          contractNumber: data.contractNumber,
          description: data.description || null,
          startDate,
          endDate,
          renewalDate,
          amount: data.amount,
          currency: data.currency || "EUR",
          billingFrequency: data.billingFrequency,
          paymentTerms: data.paymentTerms,
          issuerId: data.issuerId,
          vatTreatment: data.vatTreatment,
          invoiceTaxRate: data.invoiceTaxRate,
          purchaseOrder: data.purchaseOrder,
          purchaseOrderRequired: data.purchaseOrderRequired,
          paymentMethod: data.paymentMethod,
          earlyDiscount: data.earlyDiscount,
          latePenaltyRate: data.latePenaltyRate,
          latePenaltyBasis: data.latePenaltyBasis,
          status: data.status || "Active",
          signedDate,
          notes: data.notes || null,
          fileUrl,
        },
        include: {
          client: true,
          recurringBilling: true,
        },
      });

      if (fileUrl && storagePath) {
        await tx.document.create({
          data: {
            name: fileName,
            type: "SignedContract",
            fileUrl,
            storagePath,
            fileSize,
            mimeType: file?.mimeType || "application/pdf",
            clientId: contract.clientId,
            contractId: contract.id,
          },
        });
      }

      if (data.autoSetupRecurring && data.billingFrequency !== "One-time") {
        await tx.recurringBilling.create({
          data: {
            contractId: contract.id,
            frequency: data.billingFrequency,
            amount: data.amount,
            currency: data.currency || "EUR",
            nextInvoiceDate: startDate,
            active: true,
          },
        });
      }

      const expiration = this.getExpirationInfo(contract.endDate, contract.status);
      return {
        ...contract,
        totalInvoiced: 0,
        totalPaid: 0,
        invoices: [],
        expiration,
      };
    };
    try {
      return transaction ? await create(transaction) : await db.$transaction(create);
    } catch (error) {
      if (storagePath) await StorageService.deleteFile(storagePath);
      throw error;
    }
  }

  static async attachContractDocument(
    contractId: string,
    file: { buffer: Buffer; fileName: string; mimeType: string }
  ) {
    const contract = await db.contract.findUnique({ where: { id: contractId } });
    if (!contract) throw new Error("Contract not found");

    const fileName = file.fileName || `Contract_${contract.contractNumber}.pdf`;
    const uploaded = await StorageService.uploadFile(
      file.buffer,
      fileName,
      file.mimeType || "application/pdf",
      "contracts"
    );

    await db.$transaction(async (tx) => {
      await tx.contract.update({
        where: { id: contractId },
        data: { fileUrl: uploaded.fileUrl },
      });

      await tx.document.create({
        data: {
          name: fileName,
          type: "SignedContract",
          fileUrl: uploaded.fileUrl,
          storagePath: uploaded.storagePath,
          fileSize: uploaded.fileSize,
          mimeType: uploaded.mimeType,
          clientId: contract.clientId,
          contractId: contract.id,
        },
      });
    });

    return uploaded.fileUrl;
  }

  static async updateContract(id: string, data: Partial<ContractInput>, review?: { reviewerId: string; confirmed: boolean; evidence: string }, transaction?: Prisma.TransactionClient) {
    const update = async (tx: Prisma.TransactionClient) => {
      const current = await tx.contract.findUniqueOrThrow({ where: { id } });
      const issuerChanged = data.issuerId !== undefined && current.issuerId !== data.issuerId;
      const latePenaltyBasis = issuerChanged && !current.issuerId && data.issuerId && !current.latePenaltyBasis && !data.latePenaltyBasis
        ? "RequiresReview" : data.latePenaltyBasis;
      const penaltyChanged = (latePenaltyBasis !== undefined && current.latePenaltyBasis !== latePenaltyBasis) ||
        (data.latePenaltyRate !== undefined && current.latePenaltyRate !== data.latePenaltyRate);
      const recurringTerms = data.recurringInvoiceTerms ? RecurringTermsSchema.parse(data.recurringInvoiceTerms) : data.recurringInvoiceTerms;
      const recurringChanged = recurringTerms !== undefined && JSON.stringify(recurringTerms) !== JSON.stringify(current.recurringInvoiceTerms);
      const currentSchedule = readRecurringTerms(current.recurringInvoiceTerms);
      const scheduleShape = (terms: typeof currentSchedule) => terms && [terms.frequency, terms.effectiveFrom, terms.periodDays, terms.amount, terms.installments];
      const redefinesSchedule = currentSchedule && ((recurringChanged &&
        JSON.stringify(scheduleShape(recurringTerms ?? null)) !== JSON.stringify(scheduleShape(currentSchedule))) ||
        (data.currency && data.currency !== current.currency));
      if (redefinesSchedule && await tx.invoice.findFirst({ where: {
        contractId: id, status: { notIn: ["Cancelled", "Superseded"] }, OR: [
          { status: { not: "Draft" }, installmentSlot: { not: null } },
          { installmentReview: { isNot: null } }, { paymentRequest: { isNot: null } },
        ],
      }, select: { id: true } })) {
        throw new Error("Choose a new contract version for permanent schedule changes once installments or payment requests have been recorded.");
      }
      let issuerApproval: string | undefined;
      if (issuerChanged || penaltyChanged || recurringChanged) {
        if (current.isArchived) throw new Error("Review billing terms on an active contract.");
        const evidence = review?.evidence.trim();
        if (!review?.confirmed || !evidence || evidence.length < 15) {
          throw new Error("Confirm the reviewed agreement and record its evidence before changing contract invoice terms.");
        }
        const previous: unknown[] = current.issuerApproval ? JSON.parse(current.issuerApproval) : [];
        issuerApproval = JSON.stringify([...previous, {
          reviewerId: review.reviewerId, approvedAt: new Date().toISOString(), evidence: evidence.slice(0, 2000),
          oldIssuerId: current.issuerId, issuerId: data.issuerId === undefined ? current.issuerId : data.issuerId,
          oldLatePenaltyBasis: current.latePenaltyBasis, latePenaltyBasis: latePenaltyBasis === undefined ? current.latePenaltyBasis : latePenaltyBasis,
          oldLatePenaltyRate: current.latePenaltyRate, latePenaltyRate: data.latePenaltyRate === undefined ? current.latePenaltyRate : data.latePenaltyRate,
          ...(recurringChanged && { oldRecurringInvoiceTerms: current.recurringInvoiceTerms, recurringInvoiceTerms: recurringTerms }),
        }]);
      }
      return tx.contract.update({
        where: { id },
        data: {
          ...(data.title && { title: data.title }),
          ...(data.contractNumber && { contractNumber: data.contractNumber }),
          description: data.description,
          ...(data.startDate && { startDate: new Date(data.startDate) }),
          ...(data.endDate !== undefined && { endDate: data.endDate ? new Date(data.endDate) : null }),
          ...(data.renewalDate !== undefined && { renewalDate: data.renewalDate ? new Date(data.renewalDate) : null }),
          amount: data.amount,
          ...(data.currency && { currency: data.currency }),
          ...(data.billingFrequency && { billingFrequency: data.billingFrequency }),
          paymentTerms: data.paymentTerms,
          issuerId: data.issuerId,
          issuerApproval,
          recurringInvoiceTerms: recurringTerms === null ? Prisma.DbNull : recurringTerms,
          vatTreatment: data.vatTreatment,
          invoiceTaxRate: data.invoiceTaxRate,
          purchaseOrder: data.purchaseOrder,
          purchaseOrderRequired: data.purchaseOrderRequired,
          paymentMethod: data.paymentMethod,
          earlyDiscount: data.earlyDiscount,
          latePenaltyRate: data.latePenaltyRate,
          latePenaltyBasis,
          ...(data.status && { status: data.status }),
          ...(data.signedDate !== undefined && { signedDate: data.signedDate ? new Date(data.signedDate) : null }),
          notes: data.notes,
        },
      });
    };
    return transaction ? update(transaction) : db.$transaction(update);
  }

  /**
   * Renews an existing contract:
   * 1. Preserves old contract without overwriting history
   * 2. Sets old contract status to "Expired" or keeps historical state
   * 3. Creates new contract version linked to previousContractId
   * 4. Copies/updates recurring billing if configured
   */
  static async renewContract(data: RenewContractInput) {
    return db.$transaction(async (tx) => {
      const oldContract = await tx.contract.findUnique({
        where: { id: data.contractId },
        include: { recurringBilling: true },
      });

      if (!oldContract) {
        throw new Error("Contract not found");
      }

      // Mark old contract as Expired if it was Active
      if (oldContract.status === "Active" || oldContract.status === "ExpiringSoon") {
        await tx.contract.update({
          where: { id: oldContract.id },
          data: { status: "Expired" },
        });
      }

      const startDate = new Date(data.startDate);
      const endDate = data.endDate ? new Date(data.endDate) : null;
      const renewalDate = data.renewalDate ? new Date(data.renewalDate) : null;

      // Create renewed contract version
      const newContract = await tx.contract.create({
        data: {
          clientId: oldContract.clientId,
          title: data.title,
          contractNumber: data.contractNumber,
          description: oldContract.description,
          startDate,
          endDate,
          renewalDate,
          amount: data.amount,
          currency: oldContract.currency,
          billingFrequency: data.billingFrequency,
          paymentTerms: data.paymentTerms,
          issuerId: oldContract.issuerId,
          vatTreatment: oldContract.vatTreatment,
          invoiceTaxRate: oldContract.invoiceTaxRate,
          earlyDiscount: oldContract.earlyDiscount,
          latePenaltyRate: oldContract.latePenaltyRate,
          latePenaltyBasis: oldContract.latePenaltyBasis,
          paymentMethod: oldContract.paymentMethod,
          purchaseOrderRequired: oldContract.purchaseOrderRequired,
          status: "Active",
          notes: data.notes || `Renewed from ${oldContract.contractNumber}`,
          previousContractId: oldContract.id,
        },
      });

      // Update recurring billing config if existed
      if (oldContract.recurringBilling && oldContract.recurringBilling.active) {
        await tx.recurringBilling.update({
          where: { id: oldContract.recurringBilling.id },
          data: { active: false },
        });

        if (data.billingFrequency !== "One-time") {
          await tx.recurringBilling.create({
            data: {
              contractId: newContract.id,
              frequency: data.billingFrequency,
              amount: data.amount,
              currency: oldContract.currency,
              nextInvoiceDate: startDate,
              active: true,
            },
          });
        }
      }

      return newContract;
    });
  }

  static async archiveContract(id: string) {
    return db.contract.update({
      where: { id },
      data: { isArchived: true },
    });
  }
}
