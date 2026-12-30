import { createHash } from "node:crypto";
import { sep as pathSeparator, win32 } from "node:path";
import { cleanContactText } from "./contact-text.js";
import type { MessageAddressObject, MessageStructureObject } from "imapflow";
import TurndownService from "turndown";
import { htmlTooComplex } from "./html-limits.js";
import type {
  EmailAddress,
  EmailAttachmentSummary,
  EmailSummary,
  SearchEmailsInput,
} from "../types/index.js";

const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
/** Strips leading (unless `leading` is false) and trailing slashes in linear time; the regex /^\/+|\/+$/g is quadratic on "a///...x". */
export function trimSlashes(value: string, leading = true): string {
  let start = 0;
  let end = value.length;
  if (leading) while (start < end && value[start] === "/") start += 1;
  while (end > start && value[end - 1] === "/") end -= 1;
  return value.slice(start, end);
}

const EMAIL_ID_SEPARATOR = "::";

// Multi-account support (2.1.0): rather than touching parseEmailId/createEmailId's
// already-delicate, three-generations-deep checksum format, an additional account's
// ids carry a plain slug prefix using the SAME "::" separator, stripped from the LEFT
// before handing the remainder to the unchanged, unmodified parseEmailId. The primary
// account's ids are emitted with NO prefix at all, so every existing single-account id
// (in drafts.json, snoozed.json, delivery-queue.json, or just a model's own memory of an
// id from an earlier call) keeps resolving exactly as it always did — this is additive,
// not a new generation of the format.
//
// Collision note: this only misparses if a real IMAP folder's encodeURIComponent output
// happens to exactly equal a configured account's slug followed by "::" — astronomically
// unlikely, and even then it fails safe: splitAccountPrefix would misidentify the account,
// the wrong bundle's mailbox would reject the checksum/uid as not found, and the caller
// gets a clear "invalid email id" error rather than silently touching the wrong message.
export function slugifyAccountAddress(address: string): string {
  return address
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function withAccountPrefix(accountSlug: string | undefined, emailId: string): string {
  return accountSlug ? `${accountSlug}${EMAIL_ID_SEPARATOR}${emailId}` : emailId;
}

export function splitAccountPrefix(
  emailId: string,
  knownSlugs: string[],
): { accountSlug?: string; rest: string } {
  for (const slug of knownSlugs) {
    const prefix = `${slug}${EMAIL_ID_SEPARATOR}`;
    if (emailId.startsWith(prefix)) {
      return { accountSlug: slug, rest: emailId.slice(prefix.length) };
    }
  }
  return { rest: emailId };
}

export function parseEmails(value?: string): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email);
}

// A recipient field that holds something that is not an address. The message is the whole error; the server adds
// suggestions from the contact store to it at one place (see recipientHint), so no call site has to.
export class InvalidRecipientError extends Error {
  constructor(
    readonly field: string,
    readonly invalid: string[],
  ) {
    // An entry can be text a mail header carried (reply_all and forward read recipients from the message): shown as one clean, short line.
    super(`Invalid ${field} email address(es): ${invalid.map((entry) => cleanContactText(entry, 100)).join(", ")}`);
    this.name = "InvalidRecipientError";
  }
}

export function ensureValidEmails(emails: string[], fieldName: string): void {
  const invalid = emails.filter((email) => !isValidEmail(email));
  if (invalid.length > 0) {
    throw new InvalidRecipientError(fieldName, invalid);
  }
}

const EMAIL_ID_INVALID_MESSAGE =
  "Invalid emailId. Expected the email identifier returned by get_emails or search_emails.";

// Cheap, dependency-free integrity check on an emailId — not a security
// boundary (this doesn't defend against a determined attacker, just catches
// a corrupted, hand-edited, or hallucinated id before it silently resolves
// to whatever Number(garbage) happens to produce, possibly a real UID in
// the wrong folder). Deliberately keeps folder+uid human-readable in the id
// itself, rather than fully opaque-encoding them — unlike a model-only MCP
// server, this codebase has a CLI meant for direct human use, and every log
// line, audit entry, and error message shows raw emailIds; a base64 blob
// would be a real debuggability regression for that, not just a style
// choice. `folder` is the encodeURIComponent'd segment, not the decoded
// name, so the checksum also catches a folder segment tampered with after
// encoding (encodeURIComponent output never contains "::" itself, since it
// escapes ":", so this can't collide with the separator).
//
// `uidValidity` is optional and, when present, is folded into the hash too
// — this is what lets parseEmailId tell a same-generation id from a
// stale one (see the format comment on parseEmailId below) rather than just
// an id whose folder+uid happen to still look plausible. Omitted entirely
// (not just empty-string) when the caller has no uidValidity to offer, so
// the hash input for the no-uidValidity case is byte-for-byte identical to
// what it always was — an id minted without a uidValidity is indistinguishable
// from one minted before this field existed, which is exactly the point.
function computeEmailIdChecksum(encodedFolder: string, uid: number, uidValidity?: string): string {
  const payload =
    uidValidity !== undefined
      ? `${encodedFolder}${EMAIL_ID_SEPARATOR}${uidValidity}${EMAIL_ID_SEPARATOR}${uid}`
      : `${encodedFolder}${EMAIL_ID_SEPARATOR}${uid}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 8);
}

// `uidValidity` is optional: every caller that has one available (i.e. is
// inside a withMailbox callback, or otherwise knows the mailbox's current
// UIDVALIDITY) should pass it, since it's what lets a stale, pre-generation-
// change id be told apart from a current one (see assertMailboxUidValidity).
// A caller with no uidValidity available still gets a fully working id back
// — just one that (like every id minted before this field existed) can't be
// checked for staleness later, same as the legacy 3-field format already
// tolerated before this.
export function createEmailId(folder: string, uid: number, uidValidity?: string): string {
  const encodedFolder = encodeURIComponent(folder);
  const checksum = computeEmailIdChecksum(encodedFolder, uid, uidValidity);
  return uidValidity !== undefined
    ? `${encodedFolder}${EMAIL_ID_SEPARATOR}${uidValidity}${EMAIL_ID_SEPARATOR}${uid}${EMAIL_ID_SEPARATOR}${checksum}`
    : `${encodedFolder}${EMAIL_ID_SEPARATOR}${uid}${EMAIL_ID_SEPARATOR}${checksum}`;
}

// Three formats, newest first, each one falling through to the next on
// non-match rather than raising early — an older-format id must keep
// resolving exactly as it always did:
//
//   1. <encodedFolder>::<uidValidity>::<uid>::<checksum>  (current)
//   2. <encodedFolder>::<uid>::<checksum>                 (pre-UIDVALIDITY)
//   3. <encodedFolder>::<uid>                              (pre-checksum, legacy)
//
// `uidValidity` comes back undefined for formats 2 and 3 — there is no
// integrity-checked value to hand back, and callers (assertMailboxUidValidity
// via its `if (!expectedUidValidity) return;` guard) already treat "no
// uidValidity on this id" as "unverifiable, don't block on it", not as an
// error. That's deliberate: ids in this legacy shape can live indefinitely in
// drafts.json/snoozed.json/delivery-queue.json, written long before this
// field existed and resolved long after — refusing to parse them, or
// refusing to act on them for lacking a field they predate, would be a
// regression these ids never had a chance to avoid.
export function parseEmailId(emailId: string): { folder: string; uid: number; uidValidity?: string } {
  const lastSep = emailId.lastIndexOf(EMAIL_ID_SEPARATOR);
  if (lastSep === -1) {
    throw new Error(EMAIL_ID_INVALID_MESSAGE);
  }

  const trailing = emailId.slice(lastSep + EMAIL_ID_SEPARATOR.length);
  const payload = emailId.slice(0, lastSep);
  const midSep = payload.lastIndexOf(EMAIL_ID_SEPARATOR);

  if (midSep !== -1) {
    const beforeUid = payload.slice(0, midSep);
    const uidPart = payload.slice(midSep + EMAIL_ID_SEPARATOR.length);
    const uid = Number(uidPart);

    // Newest format: <encodedFolder>::<uidValidity>::<uid>::<checksum> —
    // try this first. `beforeUid` only splits further into folder+uidValidity
    // when it itself contains a "::" — encodeURIComponent output never
    // contains "::" (it escapes ":"), so a genuine 3-field id's `beforeUid`
    // (just the encoded folder) never has one, and this branch cleanly
    // falls through to the 3-field check below for it instead of
    // misparsing it.
    const uidValiditySep = beforeUid.lastIndexOf(EMAIL_ID_SEPARATOR);
    if (uidValiditySep !== -1 && Number.isInteger(uid) && uid > 0) {
      const encodedFolder = beforeUid.slice(0, uidValiditySep);
      const uidValidity = beforeUid.slice(uidValiditySep + EMAIL_ID_SEPARATOR.length);
      if (
        /^\d+$/.test(uidValidity) &&
        computeEmailIdChecksum(encodedFolder, uid, uidValidity) === trailing
      ) {
        return { folder: decodeURIComponent(encodedFolder), uid, uidValidity };
      }
    }

    // New(er) format: <encodedFolder>::<uid>::<checksum> — verify before trusting.
    const encodedFolder = beforeUid;
    if (Number.isInteger(uid) && uid > 0 && computeEmailIdChecksum(encodedFolder, uid) === trailing) {
      // The checksum already proves encodedFolder+uid are exactly what
      // createEmailId originally encoded — a truthy-check on the decoded
      // folder here only rejected a cryptographically-verified id whenever
      // that folder happened to be "" (falls through to the legacy branch
      // below, which then parses garbage off the wrong separator and
      // throws). Trust the checksum, not an incidental truthiness check.
      return { folder: decodeURIComponent(encodedFolder), uid };
    }
  }

  // Backward compat: ids persisted before the checksum suffix was added —
  // <encodedFolder>::<uid>, no checksum. These can live indefinitely in
  // drafts.json/snoozed.json/delivery-queue.json, resolved long after the
  // process that wrote them exits, so old ids must keep working — no
  // integrity check is possible on this legacy shape, same as before.
  const folder = decodeURIComponent(payload);
  const uid = Number(trailing);
  if (folder && Number.isInteger(uid) && uid > 0) {
    return { folder, uid };
  }

  throw new Error(EMAIL_ID_INVALID_MESSAGE);
}

export function mapEnvelopeAddresses(addresses?: MessageAddressObject[]): EmailAddress[] {
  return (addresses ?? []).map((address) => ({
    name: address.name,
    address: address.address,
  }));
}

export function mapParsedAddresses(
  addresses?: { value?: Array<{ name?: string; address?: string }> } | null,
): EmailAddress[] {
  return (addresses?.value ?? []).map((address) => ({
    name: address.name,
    address: address.address,
  }));
}

// How much of a message's text the local index keeps for full-text search (PROTONMAIL_INDEX_BODY_CHARS). The default is
// the length of the preview, so out of the box the index holds nothing beyond it.
export const DEFAULT_INDEX_BODY_CHARS = 220;
export const MAX_INDEX_BODY_CHARS = 20_000;

export function previewText(value?: string, maxLength = DEFAULT_INDEX_BODY_CHARS): string | undefined {
  if (!value) {
    return undefined;
  }

  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }

  if (normalized.length <= maxLength) {
    return normalized;
  }

  return `${normalized.slice(0, maxLength - 1)}...`;
}


// One anchored, non-nested pattern: it can only start at a literal "data:" and its character
// class excludes "[" so a run of brackets cannot restart it. The previous bracket-first regexes
// were quadratic on hostile input (a 240 KB body of "[data:" took ~20 s on the event loop).
const DATA_URI = /\[?data:[^\s[\]()"'<>]*\]?/gi;

// Replaces data: URIs in text derived from mail: "[data:...]" (html-to-text's rendering of an
// alt-less <img>) becomes "[image]", a bare one "[data]". Long http(s) links are left alone.
export function redactInlineData(value?: string): string | undefined {
  if (!value) {
    return value;
  }
  return value.replace(DATA_URI, (match) => (match.startsWith("[") && match.endsWith("]") ? "[image]" : "[data]"));
}

// Replaces every <tag ...>...</tag> block with a space. The regex form (`<tag[\s\S]*?</tag>`) restarts a
// scan to the end of the text at every unclosed `<tag`, which is quadratic on hostile input; this walks
// forward once and stops at the first opening tag that has no closing tag after it.
function removeHtmlBlocks(value: string, tag: string): string {
  const open = new RegExp(`<${tag}`, "gi");
  const close = new RegExp(`</${tag}>`, "gi");
  let out = "";
  let position = 0;
  for (;;) {
    open.lastIndex = position;
    const start = open.exec(value);
    if (!start) break;
    close.lastIndex = start.index;
    const end = close.exec(value);
    if (!end) break;
    out += `${value.slice(position, start.index)} `;
    position = end.index + end[0].length;
  }
  return out + value.slice(position);
}

// <!-- ... --> including conditional comments (<!--[if mso]>...<![endif]-->). An unclosed comment runs to the end of
// the text, as it does in a browser. Linear: each search starts where the last one ended.
function removeHtmlComments(value: string): string {
  let out = "";
  let position = 0;
  for (;;) {
    const start = value.indexOf("<!--", position);
    if (start === -1) break;
    out += `${value.slice(position, start)} `;
    const end = value.indexOf("-->", start + 4);
    if (end === -1) {
      position = value.length;
      break;
    }
    position = end + 3;
  }
  return out + value.slice(position);
}

export function stripHtmlToText(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }

  // `[^<>]*` (not `[^>]+`): a tag cannot contain another `<`, so an unclosed `<` stops at the next one
  // instead of scanning to the end of the text.
  const withoutTags = removeHtmlBlocks(removeHtmlBlocks(removeHtmlComments(value), "style"), "script")
    .replace(/<[^<>]*>/g, " ");

  return previewText(decodeHtmlEntities(withoutTags), 10_000);
}

/** Like stripHtmlToText, but the whole text (up to 1 MB) with its line breaks: the body of markup not converted. */
export function htmlToPlainText(value: string): string {
  const text = removeHtmlBlocks(removeHtmlBlocks(removeHtmlComments(value), "style"), "script")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]*>/g, " ");
  return decodeHtmlEntities(text).replace(/[ \t\r\f]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim().slice(0, 1_000_000);
}

const NAMED_HTML_ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

// One pass, so "&amp;lt;" stays "&lt;" instead of being decoded twice into "<".
function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g, (match, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match;
    const codePoint = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? "", 16);
    if (!Number.isFinite(codePoint) || codePoint < 1 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return match;
    return String.fromCodePoint(codePoint);
  });
}

let markdownConverter: TurndownService | undefined;

function getMarkdownConverter(): TurndownService {
  if (markdownConverter) {
    return markdownConverter;
  }

  markdownConverter = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  // Turndown keeps the text inside these, so a styled bank or newsletter mail started with its whole stylesheet and
  // the body limit then cut off the real text.
  markdownConverter.remove(["style", "script"]);
  // Inline image syntax (![alt](src)) would dump the raw src URL into the
  // token stream — often a long tracking-pixel URL with no value to a
  // model reading the message. Keep the alt text as a plain marker instead.
  markdownConverter.addRule("image-as-marker", {
    filter: "img",
    replacement: (_content, node) => {
      const alt = (node as unknown as { getAttribute?: (name: string) => string | null }).getAttribute?.("alt");
      return alt ? `[image: ${alt}]` : "[image]";
    },
  });

  return markdownConverter;
}

const MARKDOWN_INPUT_LIMIT = 300_000;
const MARKDOWN_DEPTH_LIMIT = 400;
const VOID_HTML_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function isAsciiLetter(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

function isHtmlNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

// True when more than `limit` elements are open at the same time. One pass over the characters: a "<" that
// never turns into a complete tag (no ">" before the next "<") is dropped and scanning goes on from that next
// "<", so no stretch of text is read twice. (A regular expression for this backtracked quadratically on a
// "<" followed by a long run of letters.)
export function exceedsHtmlDepth(html: string, limit: number): boolean {
  const length = html.length;
  let depth = 0;
  let i = 0;
  while (i < length) {
    if (html.charCodeAt(i) !== 60 /* < */) {
      i += 1;
      continue;
    }
    let j = i + 1;
    const closing = html.charCodeAt(j) === 47; /* / */
    if (closing) j += 1;
    if (!isAsciiLetter(html.charCodeAt(j))) {
      i += 1;
      continue;
    }
    const nameStart = j;
    j += 1;
    while (j < length && isHtmlNameChar(html.charCodeAt(j))) j += 1;
    const name = html.slice(nameStart, j).toLowerCase();
    while (j < length) {
      const code = html.charCodeAt(j);
      if (code === 60 || code === 62) break; /* < or > */
      j += 1;
    }
    if (j >= length || html.charCodeAt(j) === 60) {
      i = j;
      continue;
    }
    // html[j] is the ">" that ends the tag
    const selfClosing = html.charCodeAt(j - 1) === 47;
    if (!VOID_HTML_TAGS.has(name) && !selfClosing) {
      if (closing) {
        depth = Math.max(0, depth - 1);
      } else if (++depth > limit) {
        return true;
      }
    }
    i = j + 1;
  }
  return false;
}

// Structure-preserving alternative to stripHtmlToText, for HTML-only emails
// (no text/plain alternative part) — this is the fallback path in
// getParsedMailDetail, not a replacement for a sender's own authored plain
// text. Markdown keeps links, lists, and emphasis instead of discarding
// them, and (per real-world comparison against other Proton MCP servers)
// costs meaningfully fewer tokens than passing raw HTML to a model.
// Links a reader may really need (leaving a list, confirming an address, resetting a password, an invitation)
// are never shortened, whatever their length.
const KEEP_LINK = /unsubscribe|opt[-_]?out|subscribe|confirm|verify|activate|reset|password|invit|calendar|\.ics\b|preferences|manage/i;

// Marketing and bank mail carry tracking links of 100-300 characters per link; in Markdown they cost tokens and say
// nothing. Keeps the link text and the host, drops the rest of the address.
export function shortenLongLinks(markdown: string, maxUrlLength = 100): string {
  const shorten = (url: string): string | undefined => {
    try {
      return `${new URL(url).origin}/…`;
    } catch {
      return undefined;
    }
  };
  // One pass over two shapes, so a [text](url) that is kept is not shortened again as a bare address.
  //  - [text](url): the text stays.
  //  - any other address: mailparser writes an HTML mail's links into its text as "text [url]", and plain-text mail
  //    carries bare addresses.
  return markdown.replace(
    // Every repetition is bounded or stops at the next "](", so a long run of "[" costs linear time.
    /\[([^\]]{0,500})\]\((https?:\/\/(?:(?!\]\()[^\s)])+)((?:\s[^)]{0,500})?)\)|https?:\/\/[^\s<>\])"']+/g,
    (match, text?: string, markdownUrl?: string) => {
      if (text !== undefined && markdownUrl !== undefined) {
        if (markdownUrl.length <= maxUrlLength || KEEP_LINK.test(markdownUrl) || KEEP_LINK.test(text)) return match;
        const short = shorten(markdownUrl);
        return short ? `[${text}](${short})` : match;
      }
      if (match.length <= maxUrlLength || KEEP_LINK.test(match)) return match;
      return shorten(match) ?? match;
    },
  );
}

export function htmlToMarkdown(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }

  // The output is capped at 10,000 characters below, so a very large message needs only its start.
  // Markup nested thousands deep without closing is a hostile pattern (turndown's work grows with the
  // square of it); real mail nests tens of levels, so fall back to the linear text stripper.
  const html = value.length > MARKDOWN_INPUT_LIMIT ? value.slice(0, MARKDOWN_INPUT_LIMIT) : value;
  if (exceedsHtmlDepth(html, MARKDOWN_DEPTH_LIMIT) || htmlTooComplex(html)) {
    return stripHtmlToText(html);
  }

  let markdown: string;
  try {
    markdown = getMarkdownConverter().turndown(html);
  } catch {
    // Malformed HTML turndown can't parse — fall back to the plain-text
    // stripper rather than surfacing an error for what's still readable mail.
    return stripHtmlToText(value);
  }

  // Not previewText: previewText collapses all whitespace to single spaces,
  // which would erase the newlines Markdown structure depends on (headings,
  // list items, paragraph breaks). Cap length only.
  const trimmed = redactInlineData(markdown.trim()) ?? "";
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > 10_000 ? `${trimmed.slice(0, 10_000)}...` : trimmed;
}

const QUOTE_BOUNDARY_LINE = /^>*\s*On .{0,160}\bwrote:\s*$/i;
const ORIGINAL_MESSAGE_BANNER = /^-{2,}\s*Original Message\s*-{2,}$/i;
// Some clients (Outlook-style) quote without either boundary line above —
// only ">"-prefixed lines. Only fold on a run this long so a one-line
// inline quote ("> just this part, right?") is left untouched.
const MIN_UNMARKED_QUOTE_RUN = 4;

function findQuoteBoundary(lines: string[]): number {
  for (let index = 0; index < lines.length; index += 1) {
    if (QUOTE_BOUNDARY_LINE.test(lines[index]) || ORIGINAL_MESSAGE_BANNER.test(lines[index])) {
      return index;
    }
  }

  let run = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim().startsWith(">")) {
      run += 1;
      if (run >= MIN_UNMARKED_QUOTE_RUN) {
        return index - run + 1;
      }
    } else if (lines[index].trim() !== "") {
      run = 0;
    }
  }

  return -1;
}

// Collapses a trailing quoted-reply block — "On <date>, <name> wrote:" (or
// an Outlook-style "-----Original Message-----" banner, or a long run of
// unmarked ">" lines) followed by everything after it — into a short
// marker instead of repeating potentially many prior replies' worth of
// text. Only ever touches a TRAILING run starting at the first recognized
// boundary; a quote appearing earlier in the body (e.g. one line quoted
// inline to respond to it) is left completely alone. Comparison against
// other Proton MCP servers found this is real, avoidable token bloat on
// any single deep-thread message, not just when reading several at once.
export function foldQuotedHistory(text: string): string {
  const lines = text.split(/\r?\n/);
  const boundary = findQuoteBoundary(lines);
  if (boundary === -1) {
    return text;
  }

  const kept = lines.slice(0, boundary).join("\n").trimEnd();
  const folded = lines.slice(boundary);
  const foldedLineCount = folded.filter((line) => line.trim() !== "").length;
  if (foldedLineCount === 0) {
    return text;
  }

  const marker = `[${foldedLineCount} line${foldedLineCount === 1 ? "" : "s"} of quoted earlier message(s) folded]`;
  return kept ? `${kept}\n\n${marker}` : marker;
}

// The ids in a References-style header as written: Message-IDs are case-sensitive.
export function parseMessageIds(value?: string | string[]): string[] {
  if (!value) {
    return [];
  }

  const raw = Array.isArray(value) ? value.join(" ") : value;
  // A message id never contains angle brackets; excluding "<" also keeps this linear on a long run of "<".
  const matches = raw.match(/<[^<>]+>/g) ?? [];
  return [...new Set(matches.map((entry) => entry.replace(/\s+/g, "")))];
}

export function extractMessageIdList(value?: string | string[]): string[] {
  const normalized = parseMessageIds(value)
    .map((entry) => normalizeMessageId(entry))
    .filter((entry): entry is string => Boolean(entry));

  return [...new Set(normalized)];
}

export function extractAttachments(
  structure?: MessageStructureObject,
): EmailAttachmentSummary[] {
  if (!structure) {
    return [];
  }

  const attachments: EmailAttachmentSummary[] = [];

  const visit = (node: MessageStructureObject): void => {
    const filename =
      node.dispositionParameters?.filename ??
      node.parameters?.name ??
      node.parameters?.filename;
    const disposition = node.disposition?.toLowerCase();
    const looksLikeAttachment =
      disposition === "attachment" || (disposition === "inline" && Boolean(filename));

    if (looksLikeAttachment || filename) {
      const classification = classifyAttachment({
        filename,
        contentType: node.type,
        disposition: node.disposition,
        cid: node.id,
      });
      attachments.push({
        id: node.part,
        filename,
        contentType: node.type,
        size: node.size,
        disposition: node.disposition,
        part: node.part,
        cid: node.id,
        isInline: disposition === "inline",
        kind: classification.kind,
        isCalendarInvite: classification.isCalendarInvite,
        isSignature: classification.isSignature,
      });
    }

    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };

  visit(structure);
  return attachments;
}

// Collapses copies of one message that show up in several folders (a Proton label or All Mail view repeats a
// message that also sits in INBOX), keyed on the RFC Message-ID. Two distinct messages in the SAME folder can share a
// Message-ID (a sender that delivers the same newsletter twice); those are separate messages and both are kept.
export function dedupeEmails(emails: EmailSummary[]): EmailSummary[] {
  const seenIds = new Set<string>();
  const foldersByMessageId = new Map<string, Set<string>>();
  const result: EmailSummary[] = [];

  for (const email of emails) {
    if (seenIds.has(email.id)) {
      continue;
    }
    seenIds.add(email.id);
    if (email.messageId) {
      const folders = foldersByMessageId.get(email.messageId);
      if (folders && !folders.has(email.folder)) {
        continue;
      }
      if (folders) {
        folders.add(email.folder);
      } else {
        foldersByMessageId.set(email.messageId, new Set([email.folder]));
      }
    }
    result.push(email);
  }

  return result;
}

function emailTime(email: Pick<EmailSummary, "date" | "internalDate">): number {
  return new Date(email.internalDate || email.date || 0).getTime();
}

export function sortEmailsByNewest<T extends Pick<EmailSummary, "date" | "internalDate" | "uid">>(
  emails: T[],
): T[] {
  // Each date is parsed once, not once per comparison.
  return emails
    .map((email) => ({ email, time: emailTime(email) }))
    .sort((left, right) => {
      if (right.time !== left.time) {
        return right.time - left.time;
      }

      return right.email.uid - left.email.uid;
    })
    .map((entry) => entry.email);
}

// The first element sortEmailsByNewest would return, without sorting everything.
export function newestEmail<T extends Pick<EmailSummary, "date" | "internalDate" | "uid">>(
  emails: T[],
): T | undefined {
  let best: T | undefined;
  let bestTime = 0;
  for (const email of emails) {
    const time = emailTime(email);
    if (best === undefined || time > bestTime || (time === bestTime && email.uid > best.uid)) {
      best = email;
      bestTime = time;
    }
  }
  return best;
}

// A tool argument that could not be read as what it should be. The server maps it to InvalidParams, so
// the caller is told, instead of the argument being ignored and a default used.
export class InvalidArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidArgumentError";
  }
}

// Reads an integer argument: a number, or a string that holds one ("5"), clamped to [min, max]. Nothing given
// (undefined, null, "") uses the default. Anything else is an error rather than a silent default.
export function normalizeLimit(
  value: unknown,
  defaultValue: number,
  min = 1,
  max = 250,
): number {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  let number: number;
  if (typeof value === "number") {
    number = value;
  } else if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) {
    number = Number(value);
  } else {
    throw new InvalidArgumentError(`Expected a number but got ${JSON.stringify(value)}.`);
  }
  if (Number.isNaN(number)) {
    throw new InvalidArgumentError("Expected a number but got NaN.");
  }

  const rounded = Math.trunc(number);
  if (rounded < min) {
    return min;
  }
  if (rounded > max) {
    return max;
  }
  return rounded;
}

// Like normalizeLimit, but "nothing given" stays undefined, for arguments whose default lives in the service.
export function optionalInteger(value: unknown, min: number, max: number): number | undefined {
  return value === undefined || value === null || value === "" ? undefined : normalizeLimit(value, min, min, max);
}

// A number argument that may be absent (a filter such as sizeLarger): absent stays undefined, "1.5" and 1.5
// both read as 1.5, anything unreadable is an error, and the value is kept inside [min, max].
export function optionalNumber(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  let number: number;
  if (typeof value === "number") {
    number = value;
  } else if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) {
    number = Number(value);
  } else {
    throw new InvalidArgumentError(`Expected a number but got ${JSON.stringify(value)}.`);
  }
  if (Number.isNaN(number)) throw new InvalidArgumentError("Expected a number but got NaN.");
  return Math.min(max, Math.max(min, number));
}

const TRUE_WORDS = new Set(["true", "yes", "1", "on"]);
const FALSE_WORDS = new Set(["false", "no", "0", "off"]);

// Reads a boolean argument. Clients and models do send "true" and 1; reading only a real boolean made
// dryRun:"true" run for real and isRead:"false" mark a message read. Nothing given uses the default; a value
// that is none of the recognised spellings is an error, never a silent default.
export function optionalBoolean(value: unknown): boolean | undefined {
  return value === undefined || value === null || value === "" ? undefined : normalizeBoolean(value, false);
}

export function normalizeBoolean(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  } else if (typeof value === "string") {
    const word = value.trim().toLowerCase();
    if (word === "") return defaultValue;
    if (TRUE_WORDS.has(word)) return true;
    if (FALSE_WORDS.has(word)) return false;
  }
  throw new InvalidArgumentError(`Expected true or false but got ${JSON.stringify(value)}.`);
}

// ---- Non-ASCII search criteria --------------------------------------------------------------
// Proton Bridge's IMAP SEARCH never matches a non-ASCII value (verified live: "Pelcová", "für",
// "książki", "Prägung" all return nothing, on any imapflow version, even for mail that plainly
// contains them). So a criterion with such characters is answered in two steps: narrow the IMAP
// query to the longest ASCII run of the value, which is always a substring of any true match and so
// returns a superset, then verify each candidate locally, ignoring accents and case.

const FOLD_EXTRA: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" };

export function hasNonAscii(value: string | undefined): boolean {
  return value !== undefined && /[^\x00-\x7f]/.test(value);
}

const NON_ASCII = /[^\x00-\x7f]/;

// Lowercase, strip combining accents, and spell out the letters Unicode does not decompose.
export function foldSearchText(value: string): string {
  // Plain ASCII (most of the text the index compares) folds to just its lower case: skip the Unicode
  // normalisation, which is most of the cost when this runs for every row of a large mailbox.
  if (!NON_ASCII.test(value)) return value.toLowerCase();
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[ßæœøłđðþı]/g, (letter) => FOLD_EXTRA[letter] ?? letter);
}

// Letters that people also write as a letter pair when they cannot type them: Müller/Mueller,
// Köln/Koeln, Søren/Soeren, Åre/Aare. Folding alone (Müller -> muller) cannot match the pair spelling.
const SPELLED_OUT: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", ø: "oe", å: "aa" };

// The value with those letters spelled out as pairs, or undefined when it has none.
function spelledOutText(value: string): string | undefined {
  if (!NON_ASCII.test(value)) return undefined;
  const lower = value.normalize("NFC").toLowerCase();
  if (!/[äöüøå]/.test(lower)) return undefined;
  return foldSearchText(lower.replace(/[äöüøå]/g, (letter) => SPELLED_OUT[letter] ?? letter));
}

// What a stored text is searched as: its folded form plus, when it has such letters, the spelled-out
// form (`Müller` -> "muller" and "mueller"). Plain spelling stays alone, so "Dueck" is NOT also found as "duck".
export function searchKey(value: string): string {
  const folded = foldSearchText(value);
  const spelled = spelledOutText(value);
  // A newline, not a space: a term made of several words must not match across the join.
  return spelled !== undefined && spelled !== folded ? `${folded}\n${spelled}` : folded;
}

// What a search term is looked for as: one spelling, or both when the term has such letters.
// Empty when the term has nothing searchable in it.
export function searchNeedles(value: string): string[] {
  const folded = foldSearchText(value);
  const spelled = spelledOutText(value);
  const forms = spelled !== undefined && spelled !== folded ? [folded, spelled] : [folded];
  // A term made only of combining marks folds to "", which would "contain-match" every text. It has no
  // searchable content, so it matches nothing.
  return forms.filter((form) => form !== "");
}

// Accent-, case- and spelling-insensitive "contains".
export function searchIncludes(haystack: string, needle: string): boolean {
  const key = searchKey(haystack);
  return searchNeedles(needle).some((candidate) => key.includes(candidate));
}

// Accent-, case- and spelling-insensitive equality (labels, folder names).
export function searchEquals(a: string, b: string): boolean {
  const keys = searchKey(a).split("\n");
  return searchNeedles(b).some((form) => keys.includes(form));
}

// Longest run of ASCII letters/digits in the value ("Pelcová" -> "Pelcov"), or "" when there is
// nothing usable (fewer than 2 characters would match far too much to be worth sending).
export function asciiNarrowing(value: string): string {
  const runs = value.match(/[A-Za-z0-9]+/g) ?? [];
  const longest = runs.reduce((best, run) => (run.length > best.length ? run : best), "");
  return longest.length >= 2 ? longest : "";
}

export type NonAsciiCriteria = Partial<Record<"query" | "from" | "to" | "cc" | "bcc" | "subject", string>>;

const NON_ASCII_FIELDS = ["query", "from", "to", "cc", "bcc", "subject"] as const;

// Splits the input into what Bridge can evaluate (non-ASCII values replaced by their ASCII
// narrowing, or removed) and the criteria that must be verified locally. `criteria` is undefined
// when nothing needs it, so the common ASCII-only search is untouched.
export function splitNonAsciiCriteria(input: SearchEmailsInput): { imapInput: SearchEmailsInput; criteria?: NonAsciiCriteria } {
  const imapInput: SearchEmailsInput = { ...input };
  const criteria: NonAsciiCriteria = {};
  for (const field of NON_ASCII_FIELDS) {
    const value = input[field];
    if (!hasNonAscii(value)) continue;
    criteria[field] = value;
    const narrowed = asciiNarrowing(value as string);
    if (narrowed) imapInput[field] = narrowed;
    else delete imapInput[field];
  }
  return Object.keys(criteria).length > 0 ? { imapInput, criteria } : { imapInput };
}

function addressText(entries: Array<{ name?: string; address?: string }> | undefined): string {
  return (entries ?? []).map((entry) => `${entry.name ?? ""} ${entry.address ?? ""}`).join(" ");
}

// Local, accent- and case-insensitive check of the criteria Bridge could not evaluate. `bodyText`
// is only needed for a non-ASCII free-text `query`.
export function matchesNonAsciiCriteria(email: EmailSummary, criteria: NonAsciiCriteria, bodyText?: string): boolean {
  const has = searchIncludes;
  if (criteria.from && !has(addressText(email.from), criteria.from)) return false;
  if (criteria.to && !has(addressText(email.to), criteria.to)) return false;
  if (criteria.cc && !has(addressText(email.cc), criteria.cc)) return false;
  if (criteria.bcc && !has(addressText((email as { bcc?: Array<{ name?: string; address?: string }> }).bcc), criteria.bcc)) return false;
  if (criteria.subject && !has(email.subject ?? "", criteria.subject)) return false;
  if (criteria.query) {
    const everything = [email.subject, addressText(email.from), addressText(email.to), addressText(email.cc), email.preview, bodyText].filter(Boolean).join(" ");
    if (!has(everything, criteria.query)) return false;
  }
  return true;
}

export function matchesLocalSearchFilters(
  email: EmailSummary,
  filters: SearchEmailsInput,
): boolean {
  if (typeof filters.hasAttachment === "boolean" && email.hasAttachments !== filters.hasAttachment) {
    return false;
  }

  if (filters.threadId && email.threadId !== filters.threadId) {
    return false;
  }

  if (filters.label) {
    const labelNeedle = filters.label.toLowerCase();
    const folderMatch = labelMatchesFolder(email.folder, filters.label);
    const labelMatch = email.labels.some((label) => label.toLowerCase() === labelNeedle);
    if (!folderMatch && !labelMatch) {
      return false;
    }
  }

  if (filters.attachmentName) {
    const attachmentNeedle = filters.attachmentName.toLowerCase();
    const match = email.attachments.some((attachment) =>
      (attachment.filename || "").toLowerCase().includes(attachmentNeedle),
    );
    if (!match) {
      return false;
    }
  }

  if (filters.senderDomain) {
    const senderDomain = filters.senderDomain.toLowerCase();
    const match = email.from.some((entry) => extractDomain(entry.address || "") === senderDomain);
    if (!match) {
      return false;
    }
  }

  if (filters.mailboxRole) {
    const roleNeedle = filters.mailboxRole.toLowerCase();
    const roles = new Set(
      [email.folder, ...email.labels]
        .map((value) => normalizeMailboxLabel(value))
        .filter((value): value is string => Boolean(value))
        .map((value) => value.toLowerCase()),
    );
    if (!roles.has(roleNeedle)) {
      return false;
    }
  }

  return true;
}

// Proton Bridge does not send X-GM-LABELS, so a message's `labels` is empty there and a
// label is only visible as a folder: label "Newsletters" is the folder "Labels/Newsletters"
// (custom folders live under "Folders/"). Matching only the bare folder path meant that
// `label: "Newsletters"` never matched anything — found live, after a 26 s scan of every
// folder. Case-insensitive; the exact path (e.g. "Labels/Newsletters", "INBOX") still matches.
export function labelMatchesFolder(folder: string, label: string): boolean {
  const needle = label.trim().toLowerCase();
  const path = folder.toLowerCase();
  return path === needle || path === `labels/${needle}` || path === `folders/${needle}`;
}

export function stringifyForJson(value: unknown): string {
  return JSON.stringify(normalizeJsonValue(value), null, 2);
}

export function normalizeJsonValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }

  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Buffer.isBuffer(value)) {
    return value.toString("base64");
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeJsonValue(item));
  }

  if (value instanceof Set) {
    return [...value].map((item) => normalizeJsonValue(item));
  }

  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, mapValue]) => [String(key), normalizeJsonValue(mapValue)]),
    );
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, objectValue]) => {
        const normalized = normalizeJsonValue(objectValue);
        return normalized === undefined ? [] : [[key, normalized]];
      }),
    );
  }

  return String(value);
}

export function lowerCaseAddress(value?: string): string | undefined {
  return value?.trim().toLowerCase();
}

// Strips a Proton "+tag" plus-addressing suffix from the local part only
// (never touches the domain), so "user+newsletters@domain" normalizes to
// "user@domain" for self-detection purposes. NOT used for general address
// equality/deduplication (e.g. contact grouping) — stripping "+tag" there
// would wrongly conflate two different real senders who happen to both use
// "+tag" addressing, which is a real, common pattern independent of this
// account's own use of it.
function stripPlusTag(address: string): string {
  const at = address.indexOf("@");
  if (at === -1) {
    return address;
  }
  const local = address.slice(0, at);
  const plus = local.indexOf("+");
  return plus === -1 ? address : `${local.slice(0, plus)}${address.slice(at)}`;
}

// Was previously done as a bare `===` on lowercased addresses (in both
// top_senders' excludeSelf and the contacts/analytics owner exclusion) —
// missed a self-sent message using "user+tag@domain" (the configured
// account is "user@domain"), which then showed up as a "received" message
// from a stranger, and as the account's own top contact, instead of being
// recognized as self.
export function isSelfAddress(candidate: string | undefined, ownerEmail: string | undefined): boolean {
  const a = lowerCaseAddress(candidate);
  const b = lowerCaseAddress(ownerEmail);
  if (!a || !b) {
    return false;
  }
  return stripPlusTag(a) === stripPlusTag(b);
}

// Whether a message was written by the mailbox owner. The login address is compared the way every other
// "is this me" check here does (case-insensitive, a +tag ignored), and anything in the Sent folder counts too: a
// reply sent from an alias (alias@pm.me) is the owner's, but its address is not the login address.
export function isOutgoingMessage(message: { from: Array<{ address?: string }>; folder?: string }, ownerEmail?: string): boolean {
  if (normalizeMailboxLabel(message.folder) === "Sent") return true;
  if (!ownerEmail) return false;
  return message.from.some((entry) => isSelfAddress(entry.address, ownerEmail));
}

export function normalizeMessageId(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed.replace(/\s+/g, "").toLowerCase();
}

export function extractDomain(address: string): string | undefined {
  const parts = address.split("@");
  return parts.length === 2 ? parts[1].toLowerCase() : undefined;
}

export function normalizeSubjectForThread(subject: string): string {
  const collapsed = subject.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return "(no subject)";
  }

  return collapsed.replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, "").trim() || "(no subject)";
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// Well under the 255-byte limit of common filesystems, leaving room for a " (n)" suffix on a collision.
const MAX_FILE_NAME_BYTES = 200;

function cleanFileName(value: string): string {
  return value
    .normalize("NFC")
    // Controls, and the bidi overrides and tag characters that make a name read as another one ("x<RLO>fdp.exe").
    .replace(/[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\.\./g, "_")
    .trim()
    .replace(/[. ]+$/g, "");
}

// A file name taken from untrusted mail made safe to create on any platform: no path separators or control
// characters, no trailing dots or spaces (Windows drops them, so two names could collapse into one), no
// Windows device names (CON, NUL, COM1...), never "." or "..", and short enough for the filesystem.
export function sanitizeFileName(filename?: string, fallback = "attachment"): string {
  // "." and ".." (and a name of only dots and spaces) are directory references, not file names.
  let name = /^[\s.]*$/.test(filename ?? "") ? "" : cleanFileName(filename ?? "");
  if (!name) {
    name = cleanFileName(fallback) || "attachment";
  }
  // A leading dot would hide the file, or plant a settings file (".zshrc") where the folder is a home directory.
  if (name.startsWith(".") || WINDOWS_RESERVED_NAME.test(name.split(".")[0])) {
    name = `_${name}`;
  }
  if (Buffer.byteLength(name) > MAX_FILE_NAME_BYTES) {
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 && Buffer.byteLength(name.slice(dot)) <= 16 ? name.slice(dot) : "";
    let stem = Array.from(extension ? name.slice(0, dot) : name);
    while (stem.length > 1 && Buffer.byteLength(stem.join("")) + Buffer.byteLength(extension) > MAX_FILE_NAME_BYTES) {
      stem = stem.slice(0, -1);
    }
    name = `${stem.join("")}${extension}`;
  }
  return name;
}

// Whether `child` is `parent` or lies below it. Appending the separator to a parent that already ends in one
// (a filesystem root: "/" or "C:\\") would give "//" and refuse every path.
export function isPathInside(parent: string, child: string, separator: string = pathSeparator): boolean {
  if (separator === "\\") {
    const path = win32.relative(parent, child);
    return path !== ".." && !path.startsWith("..\\") && !win32.isAbsolute(path);
  }
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(separator) ? parent : parent + separator);
}

// Decodes the bytes of a text attachment. The charset the sender declared is honoured (windows-1250,
// iso-8859-2... are common in mail from Poland and Czechia), a byte order mark is read and removed, and data
// that is really binary (NUL bytes, or mostly bytes that are not valid text) is not returned as text.
export function decodeAttachmentText(content: Buffer, declaredCharset?: string): string | undefined {
  if (content.length === 0) return undefined;
  let label = (declaredCharset ?? "").trim().toLowerCase().replace(/^["']|["']$/g, "");
  let bytes = content;
  if (content.length >= 3 && content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf) {
    label = "utf-8";
    bytes = content.subarray(3);
  } else if (content.length >= 2 && content[0] === 0xff && content[1] === 0xfe) {
    label = "utf-16le";
    bytes = content.subarray(2);
  } else if (content.length >= 2 && content[0] === 0xfe && content[1] === 0xff) {
    label = "utf-16be";
    bytes = content.subarray(2);
  } else if (bytes.subarray(0, 8192).includes(0)) {
    return undefined;
  }
  let decoder: InstanceType<typeof TextDecoder>;
  try {
    decoder = new TextDecoder(label || "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  const text = decoder.decode(bytes);
  let replacements = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0xfffd) replacements += 1;
  }
  if (text.length > 0 && replacements / text.length > 0.1) return undefined;
  return text;
}

export function isTextLikeMimeType(mimeType?: string): boolean {
  const normalized = mimeHeaderString(mimeType).toLowerCase();
  if (!normalized) {
    return false;
  }

  return (
    normalized.startsWith("text/") ||
    normalized.includes("json") ||
    normalized.includes("xml") ||
    normalized.includes("javascript") ||
    normalized.includes("csv")
  );
}

// MIME header values that are typed as strings are not always strings at runtime: for some
// malformed legacy messages the parsed attachment carries a structured value instead (an object
// with `value`, or an array). Calling `.toLowerCase()` on that threw "contentType?.toLowerCase is
// not a function" and aborted the whole folder's index sync. Reduce such a value to its string
// form, and to "" when there is none.
export function mimeHeaderString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = mimeHeaderString(entry);
      if (text) return text;
    }
    return "";
  }
  if (value && typeof value === "object" && typeof (value as { value?: unknown }).value === "string") {
    return (value as { value: string }).value;
  }
  return "";
}

export function classifyAttachment(input: {
  filename?: string;
  contentType?: string;
  disposition?: string;
  cid?: string;
}): Pick<EmailAttachmentSummary, "kind" | "isCalendarInvite" | "isSignature"> {
  const filename = mimeHeaderString(input.filename).toLowerCase();
  const contentType = mimeHeaderString(input.contentType).toLowerCase();
  const disposition = mimeHeaderString(input.disposition).toLowerCase();
  const cid = mimeHeaderString(input.cid).toLowerCase();

  const isCalendarInvite =
    contentType === "text/calendar" || filename.endsWith(".ics") || filename.endsWith(".ifb");
  const isSignature =
    filename === "smime.p7s" ||
    filename === "signature.asc" ||
    contentType.includes("pkcs7-signature") ||
    contentType.includes("pgp-signature");

  if (isCalendarInvite) {
    return { kind: "calendar", isCalendarInvite: true, isSignature: false };
  }
  if (isSignature) {
    return { kind: "signature", isCalendarInvite: false, isSignature: true };
  }
  if (contentType.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)$/i.test(filename) || cid) {
    return { kind: "image", isCalendarInvite: false, isSignature: false };
  }
  if (contentType === "message/rfc822" || filename.endsWith(".eml") || filename.endsWith(".msg")) {
    return { kind: "message", isCalendarInvite: false, isSignature: false };
  }
  if (
    /\.(zip|gz|tgz|bz2|rar|7z)$/i.test(filename) ||
    contentType.includes("zip") ||
    contentType.includes("compressed") ||
    contentType.includes("archive")
  ) {
    return { kind: "archive", isCalendarInvite: false, isSignature: false };
  }
  if (isTextLikeMimeType(contentType) || /\.(txt|md|csv|json|xml|html?)$/i.test(filename)) {
    return { kind: "text", isCalendarInvite: false, isSignature: false };
  }
  if (
    /\.(pdf|docx?|xlsx?|pptx?)$/i.test(filename) ||
    contentType.includes("pdf") ||
    contentType.includes("officedocument") ||
    contentType.includes("msword") ||
    contentType.includes("spreadsheet") ||
    contentType.includes("presentation")
  ) {
    return { kind: "document", isCalendarInvite: false, isSignature: false };
  }
  if (disposition === "inline" && !filename) {
    return { kind: "image", isCalendarInvite: false, isSignature: false };
  }
  return { kind: "other", isCalendarInvite: false, isSignature: false };
}

// Splits "NAME;PARAM=x:value" at the first colon that is not inside a quoted parameter value
// (ORGANIZER;CN="Doe: John":mailto:j@x.com), returning the upper-case name and the value.
function splitIcsProperty(line: string): { name: string; value: string; tzid?: string } | undefined {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      quoted = !quoted;
    } else if (char === ":" && !quoted) {
      if (index === 0) return undefined;
      const head = line.slice(0, index);
      const zone = /;TZID=(?:"([^"]*)"|([^;"]*))/i.exec(head);
      return { name: head.split(";")[0].trim().toUpperCase(), value: line.slice(index + 1).trim(), tzid: (zone?.[1] ?? zone?.[2])?.trim() || undefined };
    }
  }
  return undefined;
}

// RFC 5545 text escapes: \n is a line break, \, \; \\ are the literal character.
function unescapeIcsText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_match, char: string) => (char === "n" || char === "N" ? " " : char));
}

const ICS_TEXT_FIELDS = new Set(["SUMMARY", "LOCATION", "DESCRIPTION"]);
// Components whose own properties (e.g. the DTSTART of a daylight-saving rule) are not the event's.
const ICS_NON_EVENT_COMPONENTS = new Set(["VTIMEZONE", "DAYLIGHT", "STANDARD", "VALARM"]);

export function summarizeCalendarText(value: string): string | undefined {
  const normalized = value.replace(/\r\n?/g, "\n");
  // A line that starts with a space or tab continues the previous one (RFC 5545 line folding).
  const lines = normalized.replace(/\n[ \t]/g, "").split("\n");
  const fields = new Map<string, string>();
  const zones = new Map<string, string>();
  const componentStack: string[] = [];
  // How many open components are not the event itself; kept as a count so each property line is O(1).
  let nonEventOpen = 0;
  let method: string | undefined;
  let eventCount = 0;
  let seenEvent = false;
  // Only the first VEVENT's own properties are read when there is one: a VTIMEZONE ahead of it carries
  // its own DTSTART (e.g. 19700329T020000 for a DST rule) and a nested VALARM its own SUMMARY.
  const hasEvent = lines.some((line) => line.trim().toUpperCase() === "BEGIN:VEVENT");

  for (const line of lines) {
    const marker = /^(BEGIN|END):(\S+)\s*$/i.exec(line.trim());
    if (marker) {
      const component = marker[2].toUpperCase();
      if (marker[1].toUpperCase() === "BEGIN") {
        if (component === "VEVENT") eventCount += 1;
        componentStack.push(component);
        if (ICS_NON_EVENT_COMPONENTS.has(component)) nonEventOpen += 1;
      } else {
        if (component === "VEVENT" && componentStack[componentStack.length - 1] === "VEVENT") {
          seenEvent = true;
        }
        const closed = componentStack.pop();
        if (closed !== undefined && ICS_NON_EVENT_COMPONENTS.has(closed)) nonEventOpen -= 1;
      }
      continue;
    }
    const property = splitIcsProperty(line);
    if (!property) continue;
    const top = componentStack[componentStack.length - 1];
    if (top === "VCALENDAR" && property.name === "METHOD") {
      method = property.value.toUpperCase();
      continue;
    }
    if (nonEventOpen > 0) continue;
    if (hasEvent && (seenEvent || top !== "VEVENT")) continue;
    if (property.value && !fields.has(property.name)) {
      fields.set(property.name, ICS_TEXT_FIELDS.has(property.name) ? unescapeIcsText(property.value) : property.value);
      if (property.tzid) zones.set(property.name, property.tzid);
    }
  }

  const cancelled = method === "CANCEL" || fields.get("STATUS")?.toUpperCase() === "CANCELLED";
  // The DTEND of an all-day event is the day after its last day.
  const [starts, ends] = [fields.get("DTSTART"), fields.get("DTEND")];
  if (starts && ends && /^\d{8}$/.test(starts) && /^\d{8}$/.test(ends) && ends > starts) {
    const last = new Date(Date.UTC(+ends.slice(0, 4), +ends.slice(4, 6) - 1, +ends.slice(6) - 1));
    fields.set("DTEND", last.toISOString().slice(0, 10).replaceAll("-", ""));
  }
  // A time with a TZID is a clock reading in that zone, so the zone stays with it.
  const when = (name: string) => `${fields.get(name)}${zones.has(name) ? ` (${zones.get(name)})` : ""}`;

  const summary = [
    fields.get("SUMMARY") ? `${cancelled ? "[Cancelled] " : ""}${fields.get("SUMMARY")}` : cancelled ? "[Cancelled]" : undefined,
    fields.get("ORGANIZER"),
    fields.get("DTSTART") ? `Starts ${when("DTSTART")}` : undefined,
    fields.get("DTEND") ? `Ends ${when("DTEND")}` : undefined,
    fields.get("LOCATION") ? `Location ${fields.get("LOCATION")}` : undefined,
    eventCount > 1 ? `+${eventCount - 1} more event${eventCount === 2 ? "" : "s"}` : undefined,
  ]
    .filter(Boolean)
    .join(" | ");

  return previewText(summary || normalized, 8_000);
}

export function normalizeMailboxLabel(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  // `value` is a real IMAP folder/label path straight from imapflow (which already handles
  // IMAP's own modified-UTF-7 folder-name encoding) — it was never percent-encoded, so this
  // decode is only ever meaningful for the rare id-derived caller that already ran it through
  // encodeURIComponent. A folder that legitimately contains a bare "%" (e.g. a custom label
  // named "50% off") is not a valid percent-encoding sequence, and decodeURIComponent throws
  // URIError on it — which propagated out of recordSnapshot() and rolled back the ENTIRE
  // index snapshot over one oddly-named folder. Fall back to the raw value on that error.
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }
  const lower = decoded.toLowerCase();

  if (lower === "inbox") return "Inbox";
  if (lower === "archive") return "Archive";
  if (lower === "all mail") return "All Mail";
  if (lower === "sent" || lower === "sent mail") return "Sent";
  if (lower === "drafts") return "Drafts";
  if (lower === "spam" || lower === "junk") return "Spam";
  if (lower === "trash" || lower === "deleted messages") return "Trash";
  if (lower === "starred") return "Starred";
  if (decoded.startsWith("Labels/")) return decoded.slice("Labels/".length) || "Labels";

  return decoded;
}

/**
 * Convert a markdown string to HTML, returning both the rendered HTML and the original
 * markdown as a plain-text fallback. Handles the common patterns produced by AI assistants:
 * headings, bold/italic, inline code, fenced code blocks, links, ordered and unordered lists,
 * blockquotes, and horizontal rules.
 */
export function renderMarkdown(markdown: string): { html: string; text: string } {
  // Quotes too: this is the one escape used for text that can end up inside an attribute (a link's href), so it
  // must not depend on the URL being escaped again later.
  function escHtml(s: string): string {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Protect fenced code blocks from inline processing
  const codeBlocks: string[] = [];
  let html = markdown.replace(/```[\w]*\n?([\s\S]*?)```/g, (_, code) => {
    codeBlocks.push(`<pre><code>${escHtml((code as string).trimEnd())}</code></pre>`);
    return `\x00CODE${codeBlocks.length - 1}\x00`;
  });

  // Protect inline code
  const inlineCodes: string[] = [];
  html = html.replace(/`([^`\n]+)`/g, (_, code) => {
    inlineCodes.push(`<code>${escHtml(code as string)}</code>`);
    return `\x00IC${inlineCodes.length - 1}\x00`;
  });

  // Escape remaining HTML
  html = escHtml(html);

  // Process block-level elements line by line
  const lines = html.split("\n");
  const out: string[] = [];
  let listType: "ul" | "ol" | null = null;

  const closeList = (): void => {
    if (listType) {
      out.push(listType === "ul" ? "</ul>" : "</ol>");
      listType = null;
    }
  };

  for (const line of lines) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^### (.+)$/))) { closeList(); out.push(`<h3>${m[1]}</h3>`); continue; }
    if ((m = line.match(/^## (.+)$/)))  { closeList(); out.push(`<h2>${m[1]}</h2>`); continue; }
    if ((m = line.match(/^# (.+)$/)))   { closeList(); out.push(`<h1>${m[1]}</h1>`); continue; }
    if (/^-{3,}$/.test(line.trim()))    { closeList(); out.push("<hr>"); continue; }
    if ((m = line.match(/^&gt; (.+)$/))){ closeList(); out.push(`<blockquote>${m[1]}</blockquote>`); continue; }

    if ((m = line.match(/^[*-] (.+)$/))) {
      if (listType !== "ul") { closeList(); out.push("<ul>"); listType = "ul"; }
      out.push(`<li>${m[1]}</li>`);
      continue;
    }
    if ((m = line.match(/^\d+\. (.+)$/))) {
      if (listType !== "ol") { closeList(); out.push("<ol>"); listType = "ol"; }
      out.push(`<li>${m[1]}</li>`);
      continue;
    }

    closeList();
    if (!line.trim()) { out.push(""); continue; }
    out.push(`<p>${line}</p>`);
  }
  closeList();

  html = out.join("\n");

  // Inline formatting (order: bold+italic before bold before italic)
  html = html
    .replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    .replace(/~~(.+?)~~/g, "<del>$1</del>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, url) => {
      const trimmedUrl = (url as string).trim();
      const safeUrl = /^(https?:|mailto:)/i.test(trimmedUrl) ? trimmedUrl : "#";
      // safeUrl still lands inside a double-quoted HTML attribute — a `"`
      // in the URL (e.g. http://example.com/" onmouseover="alert(1)) would
      // otherwise close the attribute early and let arbitrary attributes
      // get injected into the <a> tag. Found live: sent through with
      // sanitizeHtml:false (a real, documented opt-out path), the raw
      // outbound HTML contained the injected onmouseover attribute
      // verbatim. The default sanitizeHtml:true path already strips
      // unknown attributes as a backstop, but this must not depend on that
      // second layer holding.
      const escapedUrl = safeUrl.replace(/"/g, "&quot;");
      return `<a href="${escapedUrl}">${text}</a>`;
    });

  // Restore protected blocks
  for (let i = 0; i < codeBlocks.length; i++) {
    html = html.replace(`\x00CODE${i}\x00`, codeBlocks[i]);
  }
  for (let i = 0; i < inlineCodes.length; i++) {
    html = html.replace(`\x00IC${i}\x00`, inlineCodes[i]);
  }

  return { html, text: markdown };
}

// Trims each item in a list response to just the requested fields, for callers
// that only need e.g. id/subject/from/date and don't want to pay the token cost
// of the full EmailSummary (preview, attachments, labels, flags, ...) on every
// row. "id" is always kept regardless of the requested field list, since it's
// what every follow-up tool call (get_email_by_id, star_email, ...) needs.
// Generic per-call bound, no side effects (unlike SimpleIMAPService's own
// withTimeout, which additionally force-disconnects its IMAP client — not
// meaningful here). Used by services whose per-item background loops
// (delivery queue sends, snooze wakes) had no timeout at all: one wedged
// call used to silently stall every other queued item indefinitely, since
// each loop's next tick only re-arms after the current pass fully settles.
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

// Trims each attachment in a search/list result down to the fields a caller
// actually needs just to SEE the result and act on it: id (required for
// get_attachment_content/save_attachment/list_attachments), filename/
// contentType/size (triage), disposition (inline vs attachment). part/cid/
// checksum/kind/isCalendarInvite/isSignature are internal-matching/dedup
// fields — still available in full via list_attachments(emailId) or
// get_email_by_id (the dedicated "look at this one message" calls, left
// untouched) — never needed just to browse search/list results. Found live:
// every attachment on every search/list result carried all 12 fields
// regardless of whether the caller ever used the extra 6, on every call, not
// just once per session (unlike the tool-schema/tier question, this is a
// per-call cost that scales with how much searching/listing actually happens).
//
// Also drops attachmentText — up to 8,000 chars of extracted text PER
// text/html, text/calendar, or plain-text attachment (populated by default
// during indexing so keyword search can match document content; PDFs and
// other binary formats are never extracted here, so this only fires for
// calendar invites / .txt / .html attachments specifically). It exists to
// make search MATCHING work, not to be re-echoed in every result that has
// one — get_email_by_id (formatEmailDetailOutput, which doesn't go through
// this function) still returns it in full for the "let me read this one
// message's attachment text" case.
//
// Also drops references — the RFC 2822 Message-ID chain for the whole thread
// (can be a dozen-plus entries for a message deep in a long thread, each
// ~60-150 chars). Found live it's carried on every search/list result even
// though nothing here ever reads it back FROM a prior list result:
// reply_to_email/reply_all_email/forward_email/create_reply_draft/
// create_thread_reply_draft all resolve their OWN references by re-fetching
// the original message's full detail internally (bundle.imapService.
// getEmailById), never from a caller-supplied value — the caller can't
// meaningfully use this except to eyeball it. get_email_by_id keeps it in
// full, same as attachmentText above.
export function trimAttachmentsForListing<T>(item: T): T {
  return compactListingFields(trimAttachmentsAndHeavyFields(item));
}

// Lossless compaction of what's LEFT on a list/search result — found live on
// real output, where each email still carried: seq (IMAP-internal, id already
// identifies the message), empty bcc/labels/attachments/cc arrays, replyTo
// identical to from, internalDate a couple of seconds off date, "name":""
// on address objects with no display name, and flags:["\\Seen"] restating
// isRead:true. None of it carries information the rest of the object doesn't,
// and it repeats on every result of every search/list call. Absent key ==
// empty/equal/false-default, so nothing is lost; uid is deliberately kept
// (it's the cursor for get_emails' beforeUid pagination) and so is flags
// when it holds anything beyond \Seen/\Flagged (e.g. \Answered).
export function compactListingFields<T>(item: T): T {
  if (!item || typeof item !== "object") {
    return item;
  }
  const source = item as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...source };

  delete out.seq;

  const compactAddresses = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map((entry) => {
          if (entry && typeof entry === "object" && (entry as Record<string, unknown>).name === "") {
            const { name: _name, ...withoutName } = entry as Record<string, unknown>;
            return withoutName;
          }
          return entry;
        })
      : value;
  for (const key of ["from", "to", "cc", "bcc", "replyTo"]) {
    if (key in out) out[key] = compactAddresses(out[key]);
  }

  const addressSet = (value: unknown): string =>
    Array.isArray(value)
      ? value
          .map((entry) => String((entry as Record<string, unknown>)?.address ?? "").toLowerCase())
          .sort()
          .join(",")
      : "";
  if (Array.isArray(out.replyTo) && out.replyTo.length > 0 && addressSet(out.replyTo) === addressSet(out.from)) {
    delete out.replyTo;
  }

  if (typeof out.internalDate === "string" && typeof out.date === "string") {
    const delta = Math.abs(new Date(out.internalDate).getTime() - new Date(out.date).getTime());
    if (Number.isFinite(delta) && delta < 60_000) {
      delete out.internalDate;
    }
  }

  if (Array.isArray(out.flags)) {
    out.flags = out.flags.filter((flag) => flag !== "\\Seen" && flag !== "\\Flagged");
  }

  for (const key of ["to", "cc", "bcc", "replyTo", "labels", "attachments", "flags"]) {
    if (Array.isArray(out[key]) && (out[key] as unknown[]).length === 0) {
      delete out[key];
    }
  }

  return out as T;
}

function trimAttachmentsAndHeavyFields<T>(item: T): T {
  const record = item as unknown as { attachments?: unknown; attachmentText?: unknown; references?: unknown };
  const hasAttachments = Array.isArray(record.attachments) && record.attachments.length > 0;
  const hasAttachmentText = record.attachmentText !== undefined;
  const hasReferences = record.references !== undefined;
  if (!hasAttachments && !hasAttachmentText && !hasReferences) {
    return item;
  }
  // Destructure attachmentText/references out rather than setting them to
  // undefined — the keys must actually be ABSENT, not present-with-an-
  // undefined-value, so they drop the same way regardless of whether a given
  // serialization path treats an undefined property as "omit" or "keep as null".
  const { attachmentText: _attachmentText, references: _references, ...rest } = item as unknown as Record<string, unknown>;
  return {
    ...(rest as T),
    ...(hasAttachments
      ? {
          attachments: (record.attachments as unknown[]).map((attachment) => {
            const a = attachment as Record<string, unknown>;
            return {
              id: a.id,
              filename: a.filename,
              contentType: a.contentType,
              size: a.size,
              disposition: a.disposition,
            };
          }),
        }
      : {}),
  } as T;
}

export function projectFields<T extends { id: string }>(
  items: T[],
  fields?: string[],
): T[] | Array<Partial<T>> {
  if (!fields || fields.length === 0) {
    return items.map(trimAttachmentsForListing);
  }

  const keep = new Set(["id", ...fields]);
  return items.map(trimAttachmentsForListing).map((item) =>
    Object.fromEntries(
      // A high-risk verdict is never projected away: the session scan has to see it.
      Object.entries(item).filter(([key, value]) => keep.has(key) || (key === "securityLevel" && value === "high")),
    ) as Partial<T>,
  );
}
