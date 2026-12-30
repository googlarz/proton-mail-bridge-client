// `driveLinks` on the draft tools: Proton Drive public links written into a draft body for the user to review. Nothing here
// talks to Drive, so expiry and password protection are only what the caller declared.

import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { parseWhen } from "./dates.js";
import type { DraftMode } from "../types/index.js";

export interface DriveLink {
  url: string;
  name?: string;
  expiresAt: string;
  passwordProtected: boolean;
}

export const MAX_DRIVE_LINKS = 20;
const MAX_URL_LENGTH = 2048;
const MAX_NAME_LENGTH = 120;
const FIELDS = new Set(["url", "name", "expiresAt", "passwordProtected"]);
const URL_PREFIX = /^https:\/\/drive\.proton\.me(?::443)?\/urls\//;
// ASCII URL characters only: a look-alike letter or a backslash never gets as far as the URL parser's normalisation.
const URL_CHARS = /^[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]+$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const PASSWORD_LINE = "The password for this link will be sent separately.";
const HEADING = "Files shared via Proton Drive:";
const HTML_OPEN = '<div data-pmb-drive-links="1">';

function urlProblem(url: string): string | undefined {
  if (url.length > MAX_URL_LENGTH) return `is longer than ${MAX_URL_LENGTH} characters`;
  if (/[\s\p{Cc}\p{Cf}]/u.test(url)) return "contains whitespace or control characters";
  if (!URL_CHARS.test(url)) return "contains characters a Proton Drive link does not have (such as look-alike letters or backslashes)";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "is not a valid URL";
  }
  if (parsed.protocol !== "https:") return "must use https";
  if (parsed.username || parsed.password) return "must not contain a user name or password";
  if (parsed.hostname !== "drive.proton.me") return "must be on the host drive.proton.me exactly";
  if (parsed.port) return "must not name a port";
  if (!URL_PREFIX.test(url) || !/^\/urls\/[^/]/.test(parsed.pathname)) return "must be a public link of the form https://drive.proton.me/urls/...";
  return undefined;
}

function cleanName(name: string): string {
  const cleaned = name
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
  return [...cleaned].slice(0, MAX_NAME_LENGTH).join("").trim();
}

export function parseDriveLinks(value: unknown, now = Date.now()): DriveLink[] {
  const fail = (message: string): never => {
    throw new McpError(ErrorCode.InvalidParams, message);
  };
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return fail("driveLinks must be an array.");
  if (value.length > MAX_DRIVE_LINKS) return fail(`driveLinks takes at most ${MAX_DRIVE_LINKS} links.`);
  return value.map((entry: unknown, index) => {
    const label = `driveLinks[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return fail(`${label} must be an object.`);
    const item = entry as Record<string, unknown>;
    const unknown = Object.keys(item).find((key) => !FIELDS.has(key));
    if (unknown !== undefined) {
      // The value is never echoed: it may be the password itself.
      return fail(/pass|pwd/i.test(unknown)
        ? `${label}: a link password is never accepted or written into a draft. Remove it, set passwordProtected, and send the password separately.`
        : `${label} has an unknown field ${JSON.stringify(unknown.slice(0, 40))}.`);
    }
    const { url, name, expiresAt, passwordProtected } = item;
    if (typeof url !== "string" || !url) return fail(`${label}.url is required.`);
    const problem = urlProblem(url);
    if (problem) return fail(`${label}.url ${problem}.`);
    if (name !== undefined && name !== null && typeof name !== "string") return fail(`${label}.name must be a string.`);
    const expires = typeof expiresAt === "string" && ISO_DATE_TIME.test(expiresAt) ? parseWhen(expiresAt) : undefined;
    if (!expires) return fail(`${label}.expiresAt is required, as an ISO 8601 date or date-time.`);
    if (expires.getTime() <= now) return fail(`${label}.expiresAt must be in the future.`);
    if (typeof passwordProtected !== "boolean") return fail(`${label}.passwordProtected is required and must be true or false.`);
    const shown = typeof name === "string" ? cleanName(name) : "";
    return { url, ...(shown ? { name: shown } : {}), expiresAt: expiresAt as string, passwordProtected };
  });
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// The date as the caller wrote it: converting to UTC could move it by a day.
const expiryDate = (link: DriveLink) => link.expiresAt.slice(0, 10);

function renderBlock(links: DriveLink[], isHtml: boolean): string {
  if (isHtml) {
    const items = links.map((link) => {
      const href = escapeHtml(link.url);
      return `<li>${escapeHtml(link.name ?? "Shared file")}<br><a href="${href}">${href}</a><br>Link expires: ${expiryDate(link)}` +
        `${link.passwordProtected ? `<br>${PASSWORD_LINE}` : ""}</li>`;
    });
    return [HTML_OPEN, `<p>${HEADING}</p>`, "<ul>", ...items, "</ul>", "</div>"].join("\n");
  }
  const items = links.map((link) =>
    [`- ${link.name ?? "Shared file"}`, `  ${link.url}`, `  Link expires: ${expiryDate(link)}`, ...(link.passwordProtected ? [`  ${PASSWORD_LINE}`] : [])].join("\n"));
  return [HEADING, ...items].join("\n");
}

// A block written by renderBlock, in either form (the draft may have switched between text and HTML since).
const HTML_BLOCK = /<div data-pmb-drive-links="1">[\s\S]*?<\/div>[ \t\r\n]*/g;
const TEXT_BLOCK = /^Files shared via Proton Drive:\r?\n(?:- [^\r\n]*\r?\n {2}https:\/\/drive\.proton\.me\S*\r?\n {2}Link expires: \d{4}-\d{2}-\d{2}(?:\r?\n {2}The password [^\r\n]*)?(?:\r?\n|$))+/gm;

// Where the quoted or forwarded original starts in a reply or forward draft (see buildReply*/buildForward* in compose.ts).
function quoteStart(body: string, isHtml: boolean, mode: DraftMode): number {
  const marker = mode === "reply"
    ? (isHtml ? /<p>On [^<]* wrote:<\/p>\s*<blockquote>/ : /^On [^\r\n]* wrote:\r?\n>/m)
    : mode === "forward"
      ? (isHtml ? /<p>---------- Forwarded message ---------<\/p>/ : /^---------- Forwarded message ---------\r?$/m)
      : undefined;
  const found = marker?.exec(body);
  return found ? found.index : body.length;
}

/**
 * The body with one block for `links`: an earlier block is replaced, and in a reply or forward draft the block stands
 * before the quoted original, which is never touched. With no links the body is returned as it is.
 */
export function placeDriveLinks(body: string, links: DriveLink[], options: { isHtml: boolean; mode: DraftMode }): string {
  if (links.length === 0) return body;
  const { isHtml, mode } = options;
  const split = quoteStart(body, isHtml, mode);
  const own = body.slice(0, split).replace(HTML_BLOCK, "").replace(TEXT_BLOCK, "");
  const quoted = body.slice(split);
  const gap = isHtml ? "\n" : "\n\n";
  const block = renderBlock(links, isHtml);
  const closing = isHtml ? own.toLowerCase().lastIndexOf("</body>") : -1;
  const placed = closing >= 0
    ? `${own.slice(0, closing).trimEnd()}${gap}${block}${gap}${own.slice(closing).trimEnd()}`
    : [own.trimEnd(), block].filter(Boolean).join(gap);
  return quoted ? `${placed}${gap}${quoted}` : placed;
}

/** What a draft tool's result says about the links it wrote. */
export function driveLinkReport(links: DriveLink[]) {
  if (links.length === 0) return {};
  return {
    driveLinks: {
      added: links.length,
      note: "Expiry dates and password protection are as declared by the caller; this server has not verified them with Proton Drive.",
      warnings: links.flatMap((link, index) =>
        link.passwordProtected ? [] : [`driveLinks[${index}] (${link.name ?? "unnamed"}) has no password: anyone who gets the link can open it until it expires.`]),
    },
  };
}
