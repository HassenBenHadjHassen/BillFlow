import db from "@/lib/db";
import { randomUUID } from "node:crypto";
import { isDraft } from "./invoice-record";
import { StorageService } from "./storage.service";

export class DocumentService {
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
        invoice: { select: { id: true, invoiceNumber: true } },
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
