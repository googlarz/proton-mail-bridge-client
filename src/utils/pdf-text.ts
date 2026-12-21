import { extractImages, getDocumentProxy } from "unpdf";
import { JobSlots, runJob } from "./child-job.js";
import { encodePng } from "./png.js";

// PDF text extraction for get_attachment_text. unpdf ships a serverless build of
// pdf.js: pure JavaScript, no native module. The parse runs in a child process
// (pdf-text-worker.js), so a heavy file cannot stall the server's event loop and a
// timeout can really stop it. Everything happens in memory; nothing is written to disk and nothing is fetched (no font or CMap
// URLs are configured, so pdf.js has nothing to download).

export const DEFAULT_PDF_MAX_MB = 10;
export const DEFAULT_PDF_MAX_PAGES = 50;
export const PDF_EXTRACTION_TIMEOUT_MS = 30_000;
export const PDF_JOB_GRACE_MS = 2000;

// A page image larger than this is not decoded for OCR.
const MAX_OCR_IMAGE_PIXELS = 20_000_000;

export interface PdfTextOptions {
  maxPages?: number;
  timeoutMs?: number;
  noQueue?: boolean;
  /** For OCR: up to this many pages without text hand back their largest image as a PNG. 0 or unset: none. */
  ocrPages?: number;
}

export interface PdfTextResult {
  text: string;
  totalPages: number;
  extractedPages: number;
  /** Pages past maxPages that were not read. 0 when the whole document was read. */
  omittedPages: number;
  truncated: boolean;
  /** Only with ocrPages: the text of each read page, and the images of pages that had none. */
  pageTexts?: string[];
  pageImages?: Array<{ page: number; png: Uint8Array }>;
}

/** The page-by-page text with its markers, and a note when pages past maxPages were left out. */
export function formatPdfPages(pageTexts: string[], totalPages: number, maxPages: number): string {
  const pages = pageTexts.map((pageText, index) => `--- Page ${index + 1} of ${totalPages} ---\n${pageText.trim()}`);
  const omittedPages = totalPages - pageTexts.length;
  if (omittedPages > 0) {
    pages.push(
      `--- Truncated: read ${pageTexts.length} of ${totalPages} pages; ${omittedPages} page${omittedPages === 1 ? "" : "s"} not included (limit PROTONMAIL_PDF_MAX_PAGES=${maxPages}) ---`,
    );
  }
  return pages.join("\n\n");
}

/** A PDF that cannot be read as text, with a message meant for the user, not a stack trace. */
export class PdfTextError extends Error {
  constructor(
    readonly reason: "encrypted" | "invalid" | "no-text-layer" | "timeout" | "busy",
    message: string,
  ) {
    super(message);
    this.name = "PdfTextError";
  }
}

export function looksLikePdf(content: Buffer, contentType?: string, filename?: string): boolean {
  if (contentType === "application/pdf" || contentType === "application/x-pdf") return true;
  // Mail clients often send PDFs as application/octet-stream; trust the file's own header then.
  const hasPdfHeader = content.subarray(0, 1024).includes("%PDF-");
  return hasPdfHeader && (!contentType || contentType === "application/octet-stream" || /\.pdf$/i.test(filename ?? ""));
}

// Like the Office reader: at most two parses at once, a queue of 16, then "busy". A PDF parse can take a few hundred MB.
const slots = new JobSlots(2, 16);
// PDF children had no memory limit before; this is a generous cap, so that a runaway parse cannot take the machine down.
const CHILD_EXEC_ARGV = ["--max-old-space-size=512"];

export async function extractPdfText(content: Buffer, options: PdfTextOptions = {}): Promise<PdfTextResult> {
  return slots.run(
    () => runPdfJob(content, options),
    () => new PdfTextError("busy", "Too many documents are being read at the moment; try again in a few seconds."),
    options.noQueue,
  );
}

async function runPdfJob(content: Buffer, options: PdfTextOptions): Promise<PdfTextResult> {
  const timeoutMs = options.timeoutMs ?? PDF_EXTRACTION_TIMEOUT_MS;
  const payload = { content, maxPages: options.maxPages ?? DEFAULT_PDF_MAX_PAGES, timeoutMs, ocrPages: options.ocrPages ?? 0 };
  const end = await runJob<{ ok: true; result: PdfTextResult } | { ok: false; reason: PdfTextError["reason"]; message: string }>(
    new URL("./pdf-text-worker.js", import.meta.url),
    payload,
    // The child enforces timeoutMs itself; this is the backstop for a parse that cannot be interrupted. In a worker
    // thread (Electron) there is no memory limit, as before.
    { timeoutMs: timeoutMs + PDF_JOB_GRACE_MS, execArgv: CHILD_EXEC_ARGV },
  );
  if (end.kind === "timeout") throw new PdfTextError("timeout", `Reading the PDF took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.`);
  if (end.kind === "message") {
    if (end.message.ok) return end.message.result;
    throw new PdfTextError(end.message.reason, end.message.message);
  }
  throw pdfDeathError(end);
}

/** What to tell the caller when the reader ended without an answer. Exported for tests. */
export function pdfDeathError(end: { started: boolean; crashed: boolean; code: number | null; signal: NodeJS.Signals | null; error?: unknown }): Error {
  if (!end.started) return new PdfTextError("invalid", "The PDF reader could not start.");
  // Killed by a signal: in practice the abort that follows hitting the memory cap.
  if (end.signal) return new PdfTextError("invalid", "The PDF is too large or complex to read.");
  if (end.crashed) return toPdfTextError(end.error);
  return new PdfTextError("invalid", `The PDF reader stopped unexpectedly (exit code ${end.code}).`);
}

/** The actual parse. Runs inside the child process; exported for it only. */
export async function extractPdfTextDirect(content: Buffer | Uint8Array, options: PdfTextOptions = {}): Promise<PdfTextResult> {
  const maxPages = options.maxPages ?? DEFAULT_PDF_MAX_PAGES;
  const timeoutMs = options.timeoutMs ?? PDF_EXTRACTION_TIMEOUT_MS;
  const ocrPages = options.ocrPages ?? 0;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  let destroy: (() => Promise<void>) | undefined;

  const work = (async (): Promise<PdfTextResult> => {
    let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
    try {
      // pdf.js may detach the buffer it is given, so it gets a copy.
      pdf = await getDocumentProxy(new Uint8Array(content), {
        useSystemFonts: false,
        disableFontFace: true,
        useWorkerFetch: false,
        isOffscreenCanvasSupported: false,
        enableXfa: false,
        verbosity: 0,
        ...(ocrPages > 0 ? { maxImageSize: MAX_OCR_IMAGE_PIXELS } : {}),
      });
    } catch (error) {
      throw toPdfTextError(error);
    }
    destroy = () => pdf.loadingTask.destroy();
    try {
      const totalPages = pdf.numPages;
      const extractedPages = Math.min(totalPages, maxPages);
      const pageTexts: string[] = [];
      const pageImages: Array<{ page: number; png: Uint8Array }> = [];
      let anyText = false;
      for (let pageNumber = 1; pageNumber <= extractedPages; pageNumber += 1) {
        if (timedOut) break;
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        const pageText = textContentToString(content.items);
        page.cleanup();
        if (pageText.trim()) anyText = true;
        else if (pageImages.length < ocrPages) {
          const png = await largestPageImage(pdf, pageNumber);
          if (png) pageImages.push({ page: pageNumber, png });
        }
        pageTexts.push(pageText);
      }
      if (!anyText && pageImages.length === 0) {
        throw new PdfTextError(
          "no-text-layer",
          "The PDF has no text layer (it is probably a scan or contains only images), so there is no text to extract.",
        );
      }
      const omittedPages = totalPages - extractedPages;
      return {
        text: formatPdfPages(pageTexts, totalPages, maxPages),
        totalPages,
        extractedPages,
        omittedPages,
        truncated: omittedPages > 0,
        ...(ocrPages > 0 ? { pageTexts, pageImages } : {}),
      };
    } catch (error) {
      throw toPdfTextError(error);
    } finally {
      await pdf.loadingTask.destroy().catch(() => {});
    }
  })();

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      void destroy?.().catch(() => {});
      reject(new PdfTextError("timeout", `Reading the PDF took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.`));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    // The losing promise must not surface as an unhandled rejection.
    work.catch(() => {});
  }
}

// A scanned page is normally one image covering the page; the largest one is what OCR should read.
async function largestPageImage(pdf: Awaited<ReturnType<typeof getDocumentProxy>>, pageNumber: number): Promise<Uint8Array | undefined> {
  let images: Awaited<ReturnType<typeof extractImages>>;
  try {
    images = await extractImages(pdf, pageNumber);
  } catch {
    return undefined;
  }
  const largest = images
    .filter((image) => image.width * image.height <= MAX_OCR_IMAGE_PIXELS)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!largest) return undefined;
  return new Uint8Array(encodePng(largest.width, largest.height, 4, largest.data));
}

type TextItem = { str?: string; hasEOL?: boolean };

function textContentToString(items: readonly unknown[]): string {
  let out = "";
  for (const raw of items) {
    const item = raw as TextItem;
    if (typeof item.str !== "string") continue;
    out += item.str;
    if (item.hasEOL) out += "\n";
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}

function toPdfTextError(error: unknown): Error {
  if (error instanceof PdfTextError) return error;
  const name = (error as { name?: string } | undefined)?.name ?? "";
  if (name === "PasswordException") {
    return new PdfTextError("encrypted", "The PDF is password-protected, so its text cannot be read.");
  }
  // InvalidPDFException, FormatError, MissingPDFException, UnknownErrorException and
  // anything else pdf.js throws on a damaged file: one plain message, no stack.
  const detail = error instanceof Error && error.message ? ` (${error.message})` : "";
  return new PdfTextError("invalid", `The PDF could not be read; the file looks damaged or is not a valid PDF${detail}.`);
}
