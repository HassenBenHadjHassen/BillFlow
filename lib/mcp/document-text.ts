import { copyFile, mkdtemp, open, realpath, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import { createWorker, OEM, type Worker } from "tesseract.js";
import WordExtractor from "word-extractor";
import { MAX_FILE_SIZE, StorageService } from "@/services/storage.service";

const PDF_PAGES_PER_READ = 3;
const MAX_TEXT_LENGTH = 16_000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/pjpeg", "image/webp"];
const WORD_TYPES = ["application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
const TEXT_TYPES = ["text/plain", "text/csv", "application/vnd.ms-excel"];

export class DocumentReadError extends Error {}

export async function readVaultFile(storagePath: string) {
  const root = await realpath(StorageService.resolveStoragePath("."));
  const file = await realpath(StorageService.resolveStoragePath(storagePath));
  const relative = path.relative(root, file);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new DocumentReadError("The document file is unavailable in the BillFlow vault.");
  }

  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_SIZE) {
      throw new DocumentReadError("The document is unavailable or exceeds BillFlow’s upload limit.");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function withOcr<T>(recognize: (read: (image: Uint8Array) => Promise<string>) => Promise<T>) {
  const langPath = await mkdtemp(path.join(tmpdir(), "billflow-ocr-"));
  const copiedFiles: string[] = [];
  let worker: Worker | undefined;
  try {
    const [{ default: english }, { default: french }] = await Promise.all([
      import("@tesseract.js-data/eng"), import("@tesseract.js-data/fra"),
    ]);
    const languages = [english, french];
    for (const language of languages) {
      const filename = `${language.code}.traineddata.gz`;
      const localFile = path.join(langPath, filename);
      await copyFile(path.join(path.dirname(language.langPath), "4.0.0_best_int", filename), localFile);
      copiedFiles.push(localFile);
    }
    const activeWorker = await new Promise<Worker>((resolve, reject) => {
      void createWorker(languages.map(({ code }) => code), OEM.LSTM_ONLY, { langPath, cacheMethod: "none", errorHandler: reject }).then(resolve, reject);
    });
    worker = activeWorker;
    return await recognize(async (image) => (await activeWorker.recognize(Buffer.from(image), { rotateAuto: true })).data.text.trim());
  } finally {
    await worker?.terminate();
    await Promise.all(copiedFiles.map((file) => unlink(file)));
    await rmdir(langPath);
  }
}

async function readPdf(file: Buffer, page: number) {
  const parser = new PDFParse({ data: new Uint8Array(file), isEvalSupported: false, verbosity: 0 });
  try {
    const { pages, total } = await parser.getText({ first: page, last: page + PDF_PAGES_PER_READ - 1 });
    if (!pages.length) throw new DocumentReadError("That PDF page is unavailable.");

    const scanned = pages.filter(({ text }) => text.replace(/[^\p{L}\p{N}]/gu, "").length < 20);
    const recognized = new Map<number, string>();
    if (scanned.length) {
      await withOcr(async (recognize) => {
        for (const { num } of scanned) {
          const rendered = await parser.getScreenshot({ partial: [num], desiredWidth: 1600, imageDataUrl: false });
          recognized.set(num, await recognize(rendered.pages[0].data));
        }
      });
    }

    const text = pages.map(({ num, text }) => {
      const ocr = recognized.get(num);
      return `Page ${num}${ocr ? " (OCR)" : ""}\n${ocr || text.trim() || "[No readable text on this page.]"}`;
    }).join("\n\n");

    const lastPage = pages[pages.length - 1].num;
    return { text, usedOcr: scanned.length > 0, lastPage, total };
  } finally {
    await parser.destroy();
  }
}

export async function readFullInvoicePdf(file: Buffer) {
  const parser = new PDFParse({ data: new Uint8Array(file), isEvalSupported: false, verbosity: 0 });
  try {
    const { pages, total } = await parser.getText();
    if (!pages.length || pages.length !== total) throw new DocumentReadError("The PDF could not be inspected in full.");
    const scanned = pages.filter(({ text }) => text.replace(/[^\p{L}\p{N}]/gu, "").length < 20);
    const recognized = new Map<number, string>();
    if (scanned.length) {
      await withOcr(async (recognize) => {
        for (const { num } of scanned) {
          const rendered = await parser.getScreenshot({ partial: [num], desiredWidth: 1600, imageDataUrl: false });
          recognized.set(num, await recognize(rendered.pages[0].data));
        }
      });
    }
    return {
      text: pages.map(({ num, text }) => recognized.get(num) ?? text).join("\n"),
      usedOcr: scanned.length > 0,
      incomplete: scanned.some(({ num }) => !recognized.get(num)?.trim()),
    };
  } finally {
    await parser.destroy();
  }
}

export async function readDocumentText(storagePath: string, mimeType: string, page: number, offset: number) {
  const file = await readVaultFile(storagePath);
  let text: string;
  let usedOcr = false;
  let lastPage = 1;
  let total = 1;

  if (mimeType === "application/pdf") {
    ({ text, usedOcr, lastPage, total } = await readPdf(file, page));
  } else {
    if (page !== 1) throw new DocumentReadError("That document page is unavailable.");

    if (WORD_TYPES.includes(mimeType)) {
      const word = await new WordExtractor().extract(file);
      text = [word.getHeaders({ includeFooters: false }), word.getBody(), word.getFootnotes(), word.getEndnotes(), word.getFooters()]
        .filter(Boolean).join("\n\n");
    } else if (TEXT_TYPES.includes(mimeType)) {
      text = new TextDecoder("utf-8").decode(file);
    } else if (IMAGE_TYPES.includes(mimeType)) {
      text = await withOcr((recognize) => recognize(file));
      usedOcr = true;
    } else {
      throw new DocumentReadError("BillFlow cannot extract text from this file format.");
    }
  }

  text = text.trim();
  if (!text) throw new DocumentReadError("No readable text was found in the document.");
  if (offset >= text.length) throw new DocumentReadError("That document continuation is unavailable.");

  let end = Math.min(offset + MAX_TEXT_LENGTH, text.length);
  if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end])) end -= 1;
  const next = end < text.length ? { page, offset: end } : lastPage < total ? { page: lastPage + 1, offset: 0 } : null;
  return { text: text.slice(offset, end), usedOcr, next };
}
