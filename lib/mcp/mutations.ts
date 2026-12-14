import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import db from "@/lib/db";
import { StorageService } from "@/services/storage.service";

export class BillFlowActionError extends Error {}

export function operationId(tool: string, key: string) {
  return `${tool}:${createHash("sha256").update(key).digest("hex")}`;
}

export function requestHash(input: unknown) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export type BillFlowTransaction = { tx: Prisma.TransactionClient; trackFile: (storagePath: string) => void };

export function operationResult<T>(operation: { requestHash: string; result: string | null }, hash: string): T {
  if (operation.requestHash !== hash) throw new BillFlowActionError("This request ID was already used with different details.");
  if (!operation.result) throw new BillFlowActionError("This operation is already in progress or its outcome needs to be checked in BillFlow.");
  return JSON.parse(operation.result) as T;
}

export async function runMutation<T>(tool: string, key: string, input: unknown, run: (transaction: BillFlowTransaction) => Promise<T>) {
  const id = operationId(tool, key);
  const hash = requestHash(input);
  const before = await db.mcpOperation.findUnique({ where: { id } });
  if (before) return operationResult<T>(before, hash);

  const newFiles: string[] = [];
  try {
    return await db.$transaction(async (tx) => {
      await tx.mcpOperation.create({ data: { id, requestHash: hash } });
      const result = await run({ tx, trackFile: (file) => newFiles.push(file) });
      await tx.mcpOperation.update({ where: { id }, data: { result: JSON.stringify(result) } });
      return result;
    }, { timeout: 15_000 });
  } catch (error) {
    const saved = await db.mcpOperation.findUnique({ where: { id } });
    const referenced = new Set((await db.document.findMany({ where: { storagePath: { in: newFiles } }, select: { storagePath: true } })).map(({ storagePath }) => storagePath));
    await Promise.all(newFiles.filter((file) => !referenced.has(file)).map((file) => StorageService.deleteFile(file)));
    if (saved?.result) return operationResult<T>(saved, hash);
    throw error;
  }
}
