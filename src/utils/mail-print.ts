// A message (or a conversation) as one self-contained HTML page to print. Everything in it comes from the sender and
// is hostile: headers and file names are escaped, the body is reduced to formatting, and nothing may load or run.

import type { AddressObject, ParsedMail } from "mailparser";
import sanitizeHtml from "sanitize-html";
import { mimeHeaderString } from "./helpers.js";
import { DATA_IMAGE_SRC } from "./html-safety.js";

export interface PrintableMessage {
  parsed: ParsedMail;
  /** Used when the message has no readable Date header. */
  internalDate?: Date | string;
  /** Where the printed copy was found. */
  folders?: string[];
  /** Remarks of this server about the message, shown with its headers. */
  notes?: string[];
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";

// What of a sender's styling is kept on paper: no colour, size, font, width or sideways offset (each can make text
// disappear), and spacing only in small amounts (a large spacer can stage a second "message" on a new page).
const SPACING = /^(0|([0-9]|[1-3][0-9]|4[0-8])(\.\d+)?(px|pt)|[0-3](\.\d+)?em)$/i;
const BORDER = /^(none|0|[1-4](px|pt) (solid|dashed|dotted|double)( (#[0-9a-f]{3,8}|[a-z]+|rgb\([\d, ]+\)))?)$/i;
const PRINT_STYLES: Record<string, RegExp[]> = {
  "margin-top": [SPACING],
  "margin-bottom": [SPACING],
  "padding-top": [SPACING],
  "padding-bottom": [SPACING],
  "line-height": [/^(normal|[12](\.\d+)?|[12]\d\d%)$/i],
  "text-align": [/^(left|right|center|justify|start|end)$/i],
  "text-decoration": [/^(none|underline|line-through)$/i],
  "font-weight": [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
  "font-style": [/^(normal|italic|oblique)$/i],
  "vertical-align": [/^(baseline|sub|super|top|middle|bottom|text-top|text-bottom)$/i],
  border: [BORDER],
  "border-top": [BORDER],
  "border-right": [BORDER],
  "border-bottom": [BORDER],
  "border-left": [BORDER],
};

// The line at the left of .mail-body is how a reader tells what the sender wrote from what this server wrote: it is
// the body's own border, which nothing inside can reach (the body is clipped to its box), and it runs on across pages.
// Indenting elements stop indenting after five levels, so nesting cannot push text off the page.
const INDENTING = ":is(ul, ol, blockquote, dd)";
const STYLE = `
body { font-family: Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.4; margin: 16px; color: #000; background: #fff; }
.message + .message { break-before: page; page-break-before: always; }
.notice { border: 1px solid #000; padding: 4px 10px; margin: 0 0 12px; }
.notice p { margin: 2px 0; }
.position { font-weight: bold; margin: 0 0 6px; }
.headers { border-collapse: collapse; margin-bottom: 12px; overflow-wrap: anywhere; }
.headers th { text-align: left; vertical-align: top; padding: 0 12px 2px 0; white-space: nowrap; }
.headers td { vertical-align: top; padding: 0 0 2px 0; }
.mail-body { display: flow-root; overflow: clip; overflow-wrap: anywhere; border-top: 1px solid #999; border-left: 3pt solid #000; padding: 12px 18pt 4px 10pt; }
.mail-body, .mail-body * { color: #000 !important; background: transparent !important; }
.mail-body * { max-width: 100% !important; }
.mail-body img { height: auto !important; max-height: 120mm; object-fit: contain; }
.mail-body table { table-layout: fixed; width: 100% !important; border-collapse: collapse; }
.mail-body :is(td, th) { overflow-wrap: anywhere; white-space: normal; }
.mail-body h1 { font-size: 18pt; }
.mail-body h2 { font-size: 15pt; }
.mail-body h3 { font-size: 13pt; }
.mail-body h4 { font-size: 11pt; }
.mail-body h5 { font-size: 10pt; }
.mail-body :is(h6, small, sub, sup) { font-size: 9pt; }
.mail-body :is(code, pre) { font-size: 10pt; }
.mail-body :is(ul, ol) { padding-left: 20pt; }
.mail-body blockquote { margin: 6pt 0; padding-left: 10pt; }
.mail-body dd { margin-left: 12pt; }
.mail-body ${Array(6).fill(INDENTING).join(" ")} { margin-left: 0 !important; padding-left: 0 !important; }
.mail-body a[href]::after { content: " [" attr(href) "]"; direction: ltr; unicode-bidi: isolate-override; }
.mail-body pre, .plain { white-space: pre-wrap; }
.plain { font-family: inherit; margin: 0; }
.attachments { border-top: 1px solid #999; margin-top: 12px; overflow-wrap: anywhere; }
.attachments h2 { font-size: 11pt; }
@page { margin: 15mm; }
@media print { body { margin: 0; } }
`;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeText = (value: string): string => value.replace(/[&<>"']/g, (character) => ENTITIES[character]);

// One line of a header or a file name. Direction overrides are dropped: they make "fdp.exe" read as "exe.pdf".
const line = (value: string): string =>
  escapeText(value.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim());

// A URL as a browser reads it: tabs and newlines anywhere, and controls and spaces at the ends, are ignored.
function browserUrl(raw: string): string {
  const value = raw.replace(/[\t\n\r]/g, "");
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  return value.slice(start, end);
}

function sanitizeBody(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [
      "p", "br", "hr", "div", "span", "b", "i", "u", "s", "strike", "sub", "sup", "small", "strong", "em", "a", "img",
      "ul", "ol", "li", "dl", "dt", "dd", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "code", "pre", "center",
      "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
    ],
    allowedAttributes: { a: ["href"], img: ["src", "alt", "width", "height"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"], "*": ["style", "dir"] },
    allowedStyles: { "*": PRINT_STYLES },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: { img: ["data"] },
    allowProtocolRelative: false,
    nonTextTags: ["script", "style", "textarea", "option", "title", "noscript", "iframe", "svg"],
    nestingLimit: 100,
    transformTags: {
      // Runs after the two below. "!important" would outrank this page's own rules.
      "*": (tagName, attribs) => {
        if (attribs.style !== undefined) attribs.style = attribs.style.replace(/![^;]*/g, "");
        return { tagName, attribs };
      },
      a: (tagName, attribs) => {
        const href = browserUrl(attribs.href ?? "");
        delete attribs.href;
        // The address is printed, so it is written as a browser would read it: direction overrides, controls and
        // look-alike host names come out encoded. One that cannot be read is dropped.
        if (/^(https?|mailto):/i.test(href) && URL.canParse(href)) attribs.href = new URL(href).href;
        return { tagName, attribs };
      },
      // Only an embedded raster image survives (mailparser has already turned cid: references into data: URLs).
      img: (tagName, attribs) => {
        const src = browserUrl(attribs.src ?? "");
        if (DATA_IMAGE_SRC.test(src)) attribs.src = src;
        else delete attribs.src;
        return { tagName, attribs };
      },
    },
    exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src,
  });
}

function addresses(value: AddressObject | AddressObject[] | undefined): string {
  return (Array.isArray(value) ? value : value ? [value] : []).map((entry) => entry.text).filter(Boolean).join(", ");
}

// This computer's clock, with the offset written out so a printed page stays unambiguous.
function localDateTime(value: Date | string | undefined): string {
  const date = value ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) return "";
  const two = (part: number) => String(part).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())} (UTC${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)})`;
}

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderMessage({ parsed, internalDate, folders, notes }: PrintableMessage, index: number, total: number): string {
  const headers: Array<[string, string]> = [
    ["From", addresses(parsed.from)],
    ["To", addresses(parsed.to)],
    ["Cc", addresses(parsed.cc)],
    ["Date", localDateTime(parsed.date ?? internalDate)],
    ["Subject", parsed.subject || "(no subject)"],
    ["Folder", (folders ?? []).join(", ")],
    ...(notes ?? []).map((note): [string, string] => ["Note", note]),
  ];
  const rows = headers
    .filter(([, value]) => value)
    .map(([name, value]) => `<tr><th>${name}</th><td>${line(value)}</td></tr>`)
    .join("\n");
  const body = typeof parsed.html === "string" && parsed.html
    ? sanitizeBody(parsed.html)
    : `<pre class="plain">${escapeText(parsed.text ?? "")}</pre>`;
  const attachments = (parsed.attachments ?? [])
    .map((attachment) => `<li>${line(mimeHeaderString(attachment.filename) || "(unnamed)")} (${fileSize(attachment.size ?? 0)})</li>`)
    .join("\n");
  return `<article class="message">
<p class="position">Message ${index + 1} of ${total}. Everything beside the vertical line is the message text.</p>
<table class="headers">
${rows}
</table>
<div class="mail-body">
${body}
</div>
${attachments ? `<section class="attachments">\n<h2>Attachments</h2>\n<ul>\n${attachments}\n</ul>\n</section>\n` : ""}</article>`;
}

/** `notices` says what a conversation export left out; it goes above the first message. */
export function renderPrintableHtml(messages: PrintableMessage[], notices: string[] = []): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>${line(messages[0]?.parsed.subject || "(no subject)")}</title>
<style>${STYLE}</style>
</head>
<body>
${notices.length ? `<div class="notice">\n${notices.map((notice) => `<p>${line(notice)}</p>`).join("\n")}\n</div>\n` : ""}${messages.map((message, index) => renderMessage(message, index, messages.length)).join("\n")}
</body>
</html>
`;
}
