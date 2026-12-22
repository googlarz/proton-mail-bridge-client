import { simpleParser, type ParsedMail } from "mailparser";
import { htmlToPlainText } from "./helpers.js";
import { htmlTooComplex } from "./html-limits.js";

/**
 * simpleParser, without its HTML-to-text conversion for markup that would stall the event loop: such a message gets the
 * text of the linear tag stripper. Throws what mailparser throws (too many MIME parts, oversized headers).
 */
export async function parseMail(source: Buffer): Promise<ParsedMail> {
  const parsed = await simpleParser(source, { skipHtmlToText: true });
  if (typeof parsed.html !== "string" || !parsed.html) return parsed;
  if (!htmlTooComplex(parsed.html)) return simpleParser(source);
  if (!parsed.text?.trim()) parsed.text = htmlToPlainText(parsed.html);
  return parsed;
}
