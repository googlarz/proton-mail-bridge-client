import { readFile, stat } from "node:fs/promises";
import { decodeBytes } from "./decoded-text.js";
import { assessMail, instructionIn, MailTaint, scanPlain, stripTagCharacters, type SecurityAssessment } from "./mail-security.js";
import { extractOfficeTextAsync, officeKind } from "./office-text.js";
import { parseMail } from "./parse-mail.js";
import { DEFAULT_PDF_MAX_MB, DEFAULT_PDF_MAX_PAGES, extractPdfText, looksLikePdf } from "./pdf-text.js";

// The scan of what a text walk cannot see: the bytes of attachments and files handed to a model or written for it.
// The text is taken out with the extractors get_attachment_text uses. What is handed to the model and cannot be read
// here taints the session like a hit ("unscanned"), rather than passing unchecked. A file that is only saved hands the
// model nothing unread, so there it is only said (`scanNote`); what can be read and matches taints either way.

export interface FileInfo {
  contentType?: string;
  filename?: string;
  /** The bytes reach the model as something it can look at, so a picture can carry words to it. */
  modelSeesImage?: boolean;
  pdfMaxMb?: number;
  pdfMaxPages?: number;
}

interface Read {
  hit?: SecurityAssessment;
  /** Why the file, or a part of it, was not read. */
  unread?: string;
}

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_ATTACHED_DEPTH = 3;
// A newsletter carries its pictures as attachments, so this is well above a handful.
const MAX_ATTACHED_FILES = 100;
// Plain text is looked for at both ends of a binary that is no document.
const BINARY_WINDOW = 200_000;
const PICTURE = /^image\/(?:png|jpe?g|gif|webp)$/;
const DOCUMENT_NAME = /\.(?:pdf|docx?|docm|dotx?|xlsx?|xlsm|xlsb|pptx?|pptm|ppsx?|rtf|od[tsp]|pages|numbers|key|epub|zip|gz|tgz|7z|rar)$/i;
const DOCUMENT_TYPE = /^(?:text\/rtf|application\/(?:pdf|msword|rtf|zip|gzip|x-zip-compressed|x-7z-compressed|x-rar|epub\+zip|vnd\.(?:ms-|openxmlformats|oasis\.opendocument|apple\.|rar)))/;
// ZIP, the old Office container, RTF, gzip, 7z, RAR.
const DOCUMENT_MAGIC = ["504b0304", "d0cf11e0", "7b5c727466", "1f8b08", "377abcaf", "52617221"];

// Exports and parsed mail carry inline pictures as data: URLs: no words in them, and long enough to pass for unread text.
const withoutPictures = (text: string): string => text.replace(/data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=]+/gi, "data:");

/** A scan's answer: a high finding is a hit, unless all it says is that the text was too long to read in full. */
function judge(assessment: SecurityAssessment | undefined): Read {
  if (assessment?.level !== "high") return {};
  const short = assessment.reasons.some((reason) => /^(?:oversized-unscanned|unscanned-depth)/.test(reason)) && !assessment.reasons.some((reason) => /^(?:The message (?!has )|Hidden text|A comment)/.test(reason));
  return short ? { unread: "only part of the file could be read" } : { hit: assessment };
}

async function readPdf(content: Buffer, info: FileInfo): Promise<Read> {
  const maxMb = info.pdfMaxMb ?? DEFAULT_PDF_MAX_MB;
  if (content.length > maxMb * 1024 * 1024) return { unread: `the PDF is larger than the ${maxMb} MB limit for reading its text` };
  try {
    const pdf = await extractPdfText(content, { maxPages: info.pdfMaxPages ?? DEFAULT_PDF_MAX_PAGES });
    return { ...judge(scanPlain(pdf.text, new MailTaint())), ...(pdf.omittedPages > 0 || pdf.truncated ? { unread: "only part of the PDF could be read" } : {}) };
  } catch (error) {
    return { unread: `the PDF could not be read (${error instanceof Error ? error.message : String(error)})` };
  }
}

async function readAttachedMessage(content: Buffer, info: FileInfo, depth: number): Promise<Read> {
  let parsed: Awaited<ReturnType<typeof parseMail>>;
  try {
    parsed = await parseMail(content);
  } catch {
    return { unread: "the attached message could not be parsed" };
  }
  // The header block too: custom headers and encoded words are shown with the file.
  const head = content.subarray(0, BINARY_WINDOW).toString("utf8").split(/\r?\n\r?\n/, 1)[0];
  const html = parsed.html ? withoutPictures(parsed.html) : parsed.html;
  const body = judge(assessMail({ subject: parsed.subject, text: withoutPictures(parsed.text ?? ""), html, from: parsed.from?.value as Array<{ address: string }> | undefined }));
  const hit = body.hit ?? instructionIn(head);
  if (hit) return { hit };
  const attached = parsed.attachments ?? [];
  if (attached.length > 0 && (depth >= MAX_ATTACHED_DEPTH || attached.length > MAX_ATTACHED_FILES)) return { unread: "the attached message carries too many or too deeply nested attachments" };
  let unread = body.unread;
  for (const file of attached) {
    const read = await readBytes(file.content, { ...info, contentType: file.contentType, filename: file.filename }, depth + 1);
    if (read.hit) return read;
    unread ??= read.unread;
  }
  return { unread };
}

async function readBytes(content: Buffer, info: FileInfo, depth: number): Promise<Read> {
  if (content.length === 0) return {};
  const contentType = String(info.contentType ?? "").split(";")[0].trim().toLowerCase();
  const filename = String(info.filename ?? "");
  if (content.length > MAX_FILE_BYTES) return PICTURE.test(contentType) && !info.modelSeesImage ? {} : { unread: `the file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB` };
  // Only what carries the format's own header goes to an extractor; text under a document's name is read as the text it is.
  if (content.subarray(0, 1024).includes("%PDF-") && (content.subarray(0, 5).toString("latin1") === "%PDF-" || looksLikePdf(content, contentType, filename))) return readPdf(content, info);
  const office = content.subarray(0, 4).toString("hex") === "504b0304" ? officeKind(content, contentType, filename) : undefined;
  if (office) {
    try {
      const document = await extractOfficeTextAsync(content, office);
      return { ...judge(scanPlain(document.text, new MailTaint())), ...(document.truncated ? { unread: "only part of the document could be read" } : {}) };
    } catch (error) {
      return { unread: `the document could not be read (${error instanceof Error ? error.message : String(error)})` };
    }
  }
  if (contentType === "message/rfc822" || contentType === "message/global" || /\.eml$/i.test(filename)) return readAttachedMessage(content, info, depth);

  const text = decodeBytes(content);
  const start = text.slice(0, 8192);
  const binary = start.includes("\0") || start.split("\uFFFD").length - 1 > start.length / 10;
  // A text with a stray NUL or two is still read whole, not only at its ends.
  const stray = start.split(/[\0\uFFFD]/).length - 1 <= start.length / 100;
  // Only plain text can be looked for in these bytes (a NUL between letters taken out).
  const rough = (): SecurityAssessment | undefined => instructionIn((text.length > 2 * BINARY_WINDOW ? `${text.slice(0, BINARY_WINDOW)}\n\n${text.slice(-BINARY_WINDOW)}` : text).replaceAll("\0", ""));
  const magic = content.subarray(0, 5).toString("hex");
  if (DOCUMENT_MAGIC.some((known) => magic.startsWith(known)) || (binary && (DOCUMENT_NAME.test(filename) || DOCUMENT_TYPE.test(contentType)))) {
    return { hit: rough(), unread: "text cannot be read from this file format here" };
  }
  if (binary && !stray) return { hit: rough() };
  // Markup can hide text from a reader, which only the message assessment looks for.
  const markup = /html|svg/.test(contentType) || /\.(?:x?html?|svg)$/i.test(filename);
  const readable = binary ? text.replaceAll("\0", "") : text;
  const words = markup ? withoutPictures(readable) : readable;
  const marked = markup ? judge(assessMail({ html: words })) : {};
  if (marked.hit) return marked;
  const plain = judge(scanPlain(words, new MailTaint()));
  return { hit: plain.hit, unread: marked.unread ?? plain.unread };
}

const notChecked = (why: string): string => `${why}, so it was not checked for instructions to an AI.`;

/** For bytes handed to the model: what the file says to an AI, or that it could not be checked; undefined when it was read and is clean. */
export async function assessFile(content: Buffer, info: FileInfo): Promise<SecurityAssessment | undefined> {
  const read = await readBytes(content, info, 0);
  if (read.hit) return read.hit;
  const picture = info.modelSeesImage === true && PICTURE.test(String(info.contentType ?? "").toLowerCase());
  const unread = read.unread ?? (picture ? "it reaches you as a picture, and words in a picture cannot be read here" : undefined);
  return unread ? { level: "high", reasons: [`unscanned-attachment: ${notChecked(unread)}`] } : undefined;
}

/** What a save found: `risk` is a hit, `scanNote` says what of the file could not be checked. */
export interface SavedAssessment {
  risk?: SecurityAssessment;
  scanNote?: string;
}

/** For bytes written to disk and not handed to the model. */
export async function assessStored(content: Buffer, info: FileInfo): Promise<SavedAssessment> {
  const read = await readBytes(content, info, 0);
  if (read.hit) return { risk: read.hit };
  return read.unread ? { scanNote: notChecked(read.unread) } : {};
}

/** A file just written for the model or the user: assessed where it now is, since the model can read it from there. */
export async function assessSavedFile(path: string, info: FileInfo = {}): Promise<SavedAssessment> {
  try {
    const { size } = await stat(path);
    if (size > MAX_FILE_BYTES) return { scanNote: notChecked(`the saved file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`) };
    return await assessStored(await readFile(path), { filename: path, ...info });
  } catch {
    return { scanNote: notChecked("the saved file could not be read back") };
  }
}

/**
 * The scan of resources/read: every content (a message, a draft, an attachment, events) is checked, a hit marks the
 * session and adds a `risk` part after it, and tag characters are removed. `file` describes the bytes of a blob.
 */
export async function scanResourceResult<T extends { contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }>(taint: MailTaint, result: T, file?: FileInfo): Promise<T> {
  const contents: T["contents"][number][] = [];
  for (const part of result.contents) {
    contents.push(typeof part.text === "string" ? { ...part, text: stripTagCharacters(part.text) } : part);
    let note: SecurityAssessment | undefined;
    if (typeof part.text === "string") {
      note = scanPlain(part.text, taint);
    } else if (typeof part.blob === "string") {
      note = await assessFile(Buffer.from(part.blob, "base64"), { contentType: part.mimeType, modelSeesImage: true, ...file });
      if (note) taint.mark(part.uri, note);
    }
    if (note) contents.push({ uri: part.uri, mimeType: "application/json", text: JSON.stringify({ risk: note }) });
  }
  return { ...result, contents };
}
