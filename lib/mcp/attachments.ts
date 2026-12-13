import path from "node:path";
import { z } from "zod";
import { MAX_FILE_SIZE } from "@/services/storage.service";
import { BillFlowActionError } from "./mutations";

export const chatGptFile = z.object({
  download_url: z.string().url(),
  file_id: z.string().min(1).max(200),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
}).strict();

function safeDownloadUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !url.hostname.endsWith(".oaiusercontent.com")) {
    throw new BillFlowActionError("Attach a file in ChatGPT so BillFlow receives an OpenAI download URL.");
  }
  return url;
}

export async function downloadChatGptFile(file: z.infer<typeof chatGptFile>, name?: string) {
  let fileUrl = safeDownloadUrl(file.download_url);
  const signal = AbortSignal.timeout(20_000);
  let response: Response;
  try {
    response = await fetch(fileUrl, { redirect: "manual", signal });
    for (let redirects = 0; response.status >= 300 && response.status < 400 && redirects < 2; redirects++) {
      const next = response.headers.get("location");
      if (!next) break;
      await response.body?.cancel();
      fileUrl = safeDownloadUrl(new URL(next, fileUrl).href);
      response = await fetch(fileUrl, { redirect: "manual", signal });
    }
  } catch (error) {
    if (error instanceof BillFlowActionError) throw error;
    throw new BillFlowActionError("ChatGPT’s file could not be downloaded. Attach the file again and retry the same request.");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new BillFlowActionError("ChatGPT’s file link is unavailable. Attach the file again and retry the same request.");
  }
  if (Number(response.headers.get("content-length")) > MAX_FILE_SIZE) {
    await response.body.cancel();
    throw new BillFlowActionError("The file exceeds BillFlow’s 25 MB upload limit.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_FILE_SIZE) {
        await reader.cancel();
        throw new BillFlowActionError("The file exceeds BillFlow’s 25 MB upload limit.");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof BillFlowActionError) throw error;
    throw new BillFlowActionError("The file download was interrupted. Retry the upload with the same request ID.");
  } finally {
    reader.releaseLock();
  }

  const mimeType = file.mime_type || response.headers.get("content-type")?.split(";")[0] || "application/octet-stream";
  const filename = path.win32.basename(name || file.file_name || "attachment");
  return { buffer: Buffer.concat(chunks, length), filename, mimeType };
}
