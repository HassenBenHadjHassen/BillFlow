import db from "@/lib/db";
import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { DocumentClassification } from "@/schemas";
import { randomUUID } from "node:crypto";
import { isDraft } from "./invoice-record";
import { StorageService } from "./storage.service";

export class DocumentService {
  static async classify(id: string, patch: z.infer<typeof DocumentClassification>, tx: Prisma.TransactionClient) {
    const document = await tx.document.findUniqueOrThrow({ where: { id }, include: { invoice: true } });
    if (document.isArchived || document.type === "Invoice" || document.paymentId || (document.invoice && !isDraft(document.invoice)) ||
        await tx.invoice.findFirst({ where: { pdfUrl: document.fileUrl }, select: { id: true } })) {
      throw new Error("Choose an active document outside the issued invoice and payment evidence records.");
    }
    if (patch.type === "Invoice") throw new Error("Choose the invoice import workflow to register evidence as an invoice.");
    const contractId = patch.contractId === undefined ? document.contractId : patch.contractId;
    const invoiceId = patch.invoiceId === undefined ? document.invoiceId : patch.invoiceId;
    const [contract, invoice, payment] = await Promise.all([
      contractId ? tx.contract.findUniqueOrThrow({ where: { id: contractId }, select: { clientId: true, isArchived: true } }) : null,
      invoiceId ? tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { clientId: true, contractId: true, isArchived: true } }) : null,
      patch.paymentId ? tx.payment.findUniqueOrThrow({ where: { id: patch.paymentId }, select: { invoiceId: true,
        invoice: { select: { clientId: true, contractId: true, isArchived: true } } } }) : null,
    ]);
    const linkedInvoice = payment?.invoice ?? invoice;
    const clientId = patch.clientId === undefined ? linkedInvoice?.clientId ?? contract?.clientId ?? document.clientId : patch.clientId;
    if ((contract && (contract.isArchived || contract.clientId !== clientId)) ||
      (linkedInvoice && (linkedInvoice.isArchived || linkedInvoice.clientId !== clientId ||
        (contractId !== null && linkedInvoice.contractId !== contractId))) ||
      (payment && invoiceId && payment.invoiceId !== invoiceId) ||
      (clientId && !await tx.client.findFirst({ where: { id: clientId, isArchived: false }, select: { id: true } }))) {
      throw new Error("Choose consistent active client, contract, invoice and payment associations.");
    }
    const data = { type: patch.type, clientId, contractId: contractId ?? linkedInvoice?.contractId ?? null,
      invoiceId: payment?.invoiceId ?? invoiceId, paymentId: patch.paymentId };
    const saved = await tx.document.update({ where: { id }, data });
    return { previous: document, saved };
  }

  static async getDocuments(filters?: {
    type?: string;
    clientId?: string;
    contractId?: string;
    invoiceId?: string;
    search?: string;
  }) {
    const where: {
      isArchived: boolean;
      type?: string;
      clientId?: string;
      contractId?: string;
      invoiceId?: string;
      name?: { contains: string };
    } = {
      isArchived: false,
    };

    if (filters?.type && filters.type !== "ALL") where.type = filters.type;
    if (filters?.clientId) where.clientId = filters.clientId;
    if (filters?.contractId) where.contractId = filters.contractId;
    if (filters?.invoiceId) where.invoiceId = filters.invoiceId;
    if (filters?.search && filters.search.trim()) {
      where.name = { contains: filters.search.trim() };
    }

    return db.document.findMany({
      where,
      orderBy: { uploadedAt: "desc" },
      include: {
        client: { select: { id: true, companyName: true } },
        contract: { select: { id: true, title: true, contractNumber: true } },
        invoice: { select: { id: true, invoiceNumber: true, status: true, issuedAt: true } },
      },
    });
  }

  static async getDocumentById(id: string) {
    return db.document.findUnique({
      where: { id },
      include: {
        client: true,
        contract: true,
        invoice: true,
        payment: true,
      },
    });
  }

  static async getDocumentsForDownload() {
    return db.document.findMany({
      where: { isArchived: false },
      orderBy: [{ uploadedAt: "desc" }, { id: "asc" }],
      select: { name: true, storagePath: true, uploadedAt: true },
    });
  }

  static async uploadDocument(
    fileBuffer: Buffer | Uint8Array,
    fileName: string,
    mimeType: string,
    type: string,
    associations: {
      clientId?: string | null;
      contractId?: string | null;
      invoiceId?: string | null;
      paymentId?: string | null;
    },
    transaction?: { tx: Pick<typeof db, "document">; trackFile: (storagePath: string) => void }
  ) {
    let folder = "general";
    if (associations.contractId) folder = `contracts/${associations.contractId}`;
    else if (associations.invoiceId) folder = `invoices/${associations.invoiceId}`;
    else if (associations.clientId) folder = `clients/${associations.clientId}`;

    const storedFile = await StorageService.uploadFile(
      fileBuffer,
      fileName,
      mimeType,
      `${folder}/${randomUUID()}`
    );

    transaction?.trackFile(storedFile.storagePath);
    const documents = transaction?.tx.document ?? db.document;
    try {
      return await documents.create({
        data: {
          name: fileName,
          type: type || "Other",
          fileUrl: storedFile.fileUrl,
          storagePath: storedFile.storagePath,
          fileSize: storedFile.fileSize,
          mimeType: storedFile.mimeType,
          clientId: associations.clientId || null,
          contractId: associations.contractId || null,
          invoiceId: associations.invoiceId || null,
          paymentId: associations.paymentId || null,
        },
      });
    } catch (error) {
      if (!transaction) await StorageService.deleteFile(storedFile.storagePath);
      throw error;
    }
  }

  static async deleteDocument(id: string) {
    const doc = await db.$transaction(async (tx) => {
      const document = await tx.document.findUniqueOrThrow({ where: { id }, include: { invoice: true } });
      if (document.type === "Invoice" || (document.invoice && !isDraft(document.invoice))) {
        throw new Error("Invoice evidence is retained in the document vault.");
      }
      if (await tx.invoice.findFirst({ where: { pdfUrl: document.fileUrl } })) throw new Error("This document is linked as an invoice PDF.");
      return tx.document.delete({ where: { id } });
    });
    await StorageService.deleteFile(doc.storagePath);
    return doc;
  }
}
