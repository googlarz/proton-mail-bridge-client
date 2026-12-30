import { tlsOptionsFor } from "../utils/tls.js";
import { parseBooleanEnv } from "../config-env.js";
import { optionalEnv } from "../utils/env.js";
import { randomUUID } from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import sanitizeHtml from "sanitize-html";
import type { ProtonMailConfig, SendEmailInput } from "../types/index.js";
import { htmlToMarkdown, isValidEmail } from "../utils/helpers.js";
import { DATA_IMAGE_SRC } from "../utils/html-safety.js";
import { isLikelyTlsMismatchError } from "./simple-imap-service.js";
import { logger } from "../utils/logger.js";

// A real signature logo is a small, roughly-square raster icon; 512KB decoded is
// generous for that while still bounding worst-case abuse (a prompt-injected
// multi-MB image inflating the outbound MIME message).
const MAX_INLINE_DATA_IMAGE_BYTES = 512 * 1024;

// [\s\S] instead of "." so the lookahead scans the WHOLE value even when it
// contains a raw newline — JS regex "." does not match "\n" without the "s"
// flag, so a value like "1px solid\nurl(evil)" would otherwise defeat this
// lookahead (it only saw up to the first newline) while still matching
// BORDER's character class (which includes \s, i.e. matches \n).
const NO_URL = "(?![\\s\\S]*(url|expression))";
const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s,.%]+\)|[a-z]+)$/i;
const LENGTH = new RegExp(`^${NO_URL}[\\w\\s.%-]+$`, "i");
const FONT_FAMILY = /^[\w\s,'"-]+$/;
const BORDER = new RegExp(`^${NO_URL}[\\w\\s#.(),%-]+$`, "i");
const SAFE_STYLES: Record<string, RegExp[]> = Object.fromEntries([
  ...["color", "background-color"].map((p) => [p, [COLOR]]),
  ...["font-size", "font-weight", "font-style", "line-height", "text-align", "text-decoration",
    "vertical-align", "width", "height", "padding", "margin",
    "padding-top", "padding-right", "padding-bottom", "padding-left",
    "margin-top", "margin-right", "margin-bottom", "margin-left"].map((p) => [p, [LENGTH]]),
  ["font-family", [FONT_FAMILY]],
  ...["border", "border-top", "border-right", "border-bottom", "border-left"].map((p) => [p, [BORDER]]),
]);

export function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n\0]/g, " ").trim();
}

// Splices a Bcc header back into an already-compiled raw MIME message — see
// buildRawMessage's preserveBcc comment for why this exists instead of asking
// MailComposer to keep it (it can't). Inserted right before the header/body
// blank-line separator so it survives regardless of how many other headers
// preceded it. If that separator can't be found (a malformed/unexpected raw
// message), the buffer is returned unchanged rather than guessing where to cut.
export function injectBccHeader(raw: Buffer, bcc: string[]): Buffer {
  const message = raw.toString("utf8");
  const separator = "\r\n\r\n";
  const separatorIndex = message.indexOf(separator);
  if (separatorIndex === -1) {
    return raw;
  }
  const headerBlock = message.slice(0, separatorIndex);
  const rest = message.slice(separatorIndex);
  const bccLine = `Bcc: ${bcc.map(sanitizeHeader).join(", ")}`;
  return Buffer.from(`${headerBlock}\r\n${bccLine}${rest}`, "utf8");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Plain-text sends (isHtml: false, no explicit htmlBody) used to go out with NO html
// part at all — a real mail client renders that as "plain text", not "normal text",
// and applySignature's html branch never fires because there's no htmlBody for it to
// append the (HTML-escaped, <br>-joined) signature block to. So a plain-text send's
// signature only ever reached the text/plain part, and any client preferring the html
// part just... didn't show one. Auto-deriving an html alternative from the same text
// (escaped, newlines as <br>) means every send is multipart/alternative like a normal
// mail client, and the signature gets its HTML treatment on this path too.
// Exported so callers building their own HTML quote/forward blocks from plain
// text (see buildReplyHtml/buildForwardHtml in index.ts) can reuse the exact
// same escape-then-<br> conversion instead of a second, parallel implementation.
export function plainTextToHtml(text: string): string {
  return escapeHtml(text).replace(/\n/g, "<br>");
}

// PROTONMAIL_SIGNATURE is plain text; appended to both the text body and,
// for HTML mail, as a <br><br> separated block escaped into the markup
// (kept simple — not itself HTML, so no separate sanitization concern).
//
// Exported so callers that wrap the user's own text in something else (a
// reply's quoted original, a forward's "---------- Forwarded message
// ---------" block) can apply the signature to their own text BEFORE
// wrapping it, instead of buildMailOptions appending it to the very end —
// after the quote — which reads as if it were part of the quoted material.
export function applySignature(
  body: string,
  htmlBody: string | undefined,
  appendSignature: boolean | undefined,
  // When isHtml is true and there's no separate htmlBody, `body` itself IS the
  // HTML source (see buildMailOptions's htmlContent derivation: `input.htmlBody ??
  // (input.isHtml ? input.body : ...)`) — but reply_to_email/reply_all_email/
  // forward_email call this BEFORE that point, to insert the signature ahead of
  // the quoted/forwarded content rather than after it, and used to always treat
  // `body` as plain text regardless of isHtml. That glued a literal `\n\n` (which
  // HTML collapses, so multiple lines visually ran together) and an UNESCAPED
  // signature onto raw HTML — sanitizeHtmlContent then stripped anything in the
  // signature that looked like a disallowed tag (e.g. a signature containing
  // literal "<Sales>" vanished outright instead of rendering as text). Passing
  // isHtml lets this branch the same way the separate-htmlBody case already does:
  // escape the signature and join with <br> instead of a raw newline.
  isHtml?: boolean,
): { body: string; htmlBody: string | undefined } {
  // A blank signature setting reaches us as an unfilled "${user_config.signature}": it must not end up in sent mail.
  const signature = optionalEnv("PROTONMAIL_SIGNATURE");
  const shouldAppend = appendSignature !== false && Boolean(signature);
  if (!shouldAppend) {
    return { body, htmlBody };
  }
  if (isHtml && htmlBody === undefined) {
    return {
      body: `${body}<br><br>${escapeHtml(signature as string).replace(/\n/g, "<br>")}`,
      htmlBody,
    };
  }
  return {
    body: `${body}\n\n${signature}`,
    htmlBody: htmlBody ? `${htmlBody}<br><br>${escapeHtml(signature as string).replace(/\n/g, "<br>")}` : htmlBody,
  };
}

// What every caller of sendEmail() gets, always complete. nodemailer 10 types `accepted`,
// `rejected` and `response` as optional, and they may hold address objects rather than
// plain strings; the draft store, the delivery queue and the tools all need the plain,
// present values, so normalize once here instead of at every call site.
export interface SendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
  response: string;
}

function addressList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (typeof entry === "string" ? entry : String((entry as { address?: unknown } | null)?.address ?? "")))
    .filter((entry) => entry.length > 0);
}

export function normalizeSendResult(info: { messageId?: string; accepted?: unknown; rejected?: unknown; response?: string }): SendResult {
  return {
    messageId: info.messageId ?? "",
    accepted: addressList(info.accepted),
    rejected: addressList(info.rejected),
    response: info.response ?? "",
  };
}

export class SMTPService {
  private transporter?: Transporter;
  // Implicit TLS unless told otherwise; see withTlsFallback.
  private secure: boolean;

  private outgoingNoteProvider?: () => string | undefined;

  /** A function that returns the note to append to every outgoing mail right now (synchronous: it is read while the mail is built). */
  setOutgoingNoteProvider(provider: (() => string | undefined) | undefined): void {
    this.outgoingNoteProvider = provider;
  }

  /** The TLS mode in use: the configured one, or the other after a detected mismatch. */
  get effectiveSecure(): boolean {
    return this.secure;
  }

  private mayDetectTlsMode: boolean;

  constructor(private readonly config: ProtonMailConfig) {
    this.secure = config.smtp.secure;
    this.mayDetectTlsMode = config.smtp.secure && config.smtp.secureExplicit !== true;
  }

  async verifyConnection(): Promise<void> {
    await this.withTlsFallback((transporter) => transporter.verify());
  }

  async sendEmail(input: SendEmailInput): Promise<SendResult> {
    return this.withTlsFallback(async (transporter) => normalizeSendResult(await transporter.sendMail(this.buildMailOptions(input))));
  }

  // Bridge's SMTP port speaks implicit TLS or STARTTLS depending on a setting in the Bridge app. With
  // PROTONMAIL_SMTP_SECURE unset the first attempt is implicit TLS; a port that answers in plaintext fails that
  // handshake ("wrong version number") before any data is sent, so trying again with STARTTLS cannot send a mail
  // twice. The switch is remembered for the rest of the run. A value set on purpose is never second-guessed.
  private async withTlsFallback<T>(run: (transporter: Transporter) => Promise<T>): Promise<T> {
    try {
      return await run(this.getTransporter());
    } catch (error) {
      if (!this.mayDetectTlsMode || !isLikelyTlsMismatchError(error)) {
        throw error;
      }
      logger.info("The SMTP port answered in plaintext; switching to STARTTLS. Set PROTONMAIL_SMTP_SECURE=false to skip the first attempt.", "SMTPService", {
        host: this.config.smtp.host,
        port: this.config.smtp.port,
      });
      this.mayDetectTlsMode = false;
      this.secure = false;
      this.transporter?.close();
      this.transporter = undefined;
      return run(this.getTransporter());
    }
  }

  // preserveBcc: only ever true for syncDraftToRemote's own call (saving to the
  // Drafts IMAP folder, never anything actually delivered to recipients).
  // nodemailer's MailComposer has no keepBcc option of its own — the underlying
  // MimeNode it builds does, but MailComposer never forwards one through — so
  // Bcc was silently dropped from every draft saved to the Proton server. That's
  // correct for what actually gets DELIVERED (a Bcc recipient must never see
  // their own address exposed to other recipients, and sendEmail()'s own path
  // through transporter.sendMail() is entirely separate from this method and
  // unaffected either way), but wrong for a DRAFT sitting in the user's own
  // mailbox: reopening it later (in this client or Proton's own web/app) should
  // still show who was meant to be Bcc'd, the same way the local draft record
  // always did. Since MailComposer can't do this itself, the Bcc header is
  // spliced back into the raw MIME text after compilation, only when asked.
  async buildRawMessage(input: SendEmailInput, preserveBcc = false): Promise<Buffer> {
    const composer = new MailComposer(this.buildMailOptions(input));
    const raw = await new Promise<Buffer>((resolve, reject) => {
      composer.compile().build((error, message) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(message);
      });
    });
    if (!preserveBcc || !input.bcc || input.bcc.length === 0) {
      return raw;
    }
    return injectBccHeader(raw, input.bcc);
  }

  async sendTestEmail(to: string, customMessage?: string, from?: string): Promise<SendResult> {
    const message =
      customMessage ??
      [
        "This is a ProtonMail MCP connectivity test.",
        "",
        `Sent at ${new Date().toISOString()}.`,
      ].join("\n");

    return this.sendEmail({
      to: [to],
      subject: "ProtonMail MCP test email",
      body: message,
      isHtml: false,
      from,
    });
  }

  async close(): Promise<void> {
    if (!this.transporter) {
      return;
    }

    this.transporter.close();
    this.transporter = undefined;
  }

  private getTransporter(): Transporter {
    if (!this.transporter) {
      this.transporter = nodemailer.createTransport({
        host: this.config.smtp.host,
        port: this.config.smtp.port,
        secure: this.secure,
        // Never send the password in plaintext: without implicit TLS the server has to offer STARTTLS.
        requireTLS: !this.secure,
        auth: {
          user: this.config.smtp.username,
          pass: this.config.smtp.password,
        },
        tls: tlsOptionsFor(this.config.smtp.host, this.config.runtime),
        // Without these a stalled server holds a send open indefinitely.
        connectionTimeout: 30_000,
        greetingTimeout: 30_000,
        socketTimeout: 120_000,
      });
    }

    return this.transporter;
  }

  private sanitizeHtmlContent(html: string): string {
    return sanitizeHtml(html, {
      allowedTags: [
        "p",
        "br",
        "b",
        "i",
        "u",
        "strong",
        "em",
        "a",
        "ul",
        "ol",
        "li",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "blockquote",
        "code",
        "pre",
        "table",
        "thead",
        "tbody",
        "tr",
        "th",
        "td",
        "span",
        "div",
        "img",
        "hr",
      ],
      allowedAttributes: {
        a: ["href"],
        // width/height are cosmetic sizing hints for an inline image (e.g. a
        // signature logo), not something that can carry an exfiltration risk
        // the way src's scheme can.
        img: ["src", "alt", "width", "height"],
        "*": ["style"],
      },
      // Inline formatting (colours, fonts, borders, spacing) so an HTML signature
      // keeps its look. Only whitelisted properties, and no value may contain
      // url()/expression() — a CSS url() is a remote-fetch beacon just like <img>.
      allowedStyles: { "*": SAFE_STYLES },
      allowedSchemes: ["http", "https", "mailto"],
      // Found live (external review): a signature configured with an inline
      // logo (attached with a Content-ID, referenced as <img src="cid:...">,
      // the standard way a mail client embeds a signature image) survived as
      // an attachment but its <img> tag was stripped entirely — img wasn't in
      // allowedTags at all — so the logo was never displayed. Allowed now, but
      // ONLY for the "cid" scheme (via allowedSchemesByTag, overriding the
      // general allowedSchemes above for this one tag) — not http/https. This
      // is OUTBOUND content sanitization: an img src reaching an external
      // http(s) URL would let a prompt-injected "signature" or quoted
      // original exfiltrate data through the URL when the recipient's client
      // loads it. cid: only ever resolves to this message's own attached
      // parts, so it carries none of that risk.
      allowedSchemesByTag: {
        img: ["cid", "data"],
      },
      allowedSchemesAppliedToAttributes: ["href", "src"],
      // Found live (external review): allowedSchemesByTag only checks a URL that
      // HAS an explicit scheme — a protocol-relative URL like
      // "//tracking.example/pixel?token=..." has none, so sanitize-html's own
      // default (allowProtocolRelative: true) let it straight through even
      // though img is scoped to "cid" above, reopening the exact remote-image
      // exfiltration risk the cid-only restriction exists to close. Any
      // recipient client that resolves it and loads remote images fires a
      // request to that host.
      allowProtocolRelative: false,
      // "data" above only admits the scheme; a data: image needs no network
      // request, but only raster image types are accepted (no svg/html payloads).
      transformTags: {
        // Only absolute http, https and mailto links mean anything in a mail. A relative or fragment-only
        // href has nothing to resolve against (and a recipient's client may resolve it against its own
        // host), so it is dropped and the link text stays. Read the value the way a browser does first.
        a: (tagName, attribs) => {
          if (attribs.href !== undefined) {
            const href = attribs.href.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
            if (/^(https?|mailto):/i.test(href)) {
              attribs.href = href;
            } else {
              delete attribs.href;
            }
          }
          return { tagName, attribs };
        },
        img: (tagName, attribs) => {
          // Check what a browser will load, not the raw attribute: it ignores leading/trailing control
          // characters and spaces in a URL and tabs/newlines anywhere in it, so " data:image/svg+xml,..."
          // or "da\nta:..." would otherwise skip the checks below (and the scheme check after this).
          const src = (attribs.src ?? "").replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
          if (attribs.src !== undefined) attribs.src = src;
          if (/^data:/i.test(src)) {
            if (!DATA_IMAGE_SRC.test(src)) {
              delete attribs.src;
            } else {
              const base64 = src.slice(src.indexOf(",") + 1);
              const decodedBytes = Math.floor(base64.length * 0.75);
              if (decodedBytes > MAX_INLINE_DATA_IMAGE_BYTES) {
                delete attribs.src;
              }
            }
          }
          return { tagName, attribs };
        },
      },
    });
  }

  private buildMailOptions(input: SendEmailInput): Record<string, unknown> {
    const attachments = (input.attachments ?? []).map((attachment) => {
      const contentDisposition: "attachment" | "inline" | undefined =
        attachment.contentDisposition === "inline"
          ? "inline"
          : attachment.contentDisposition === "attachment"
            ? "attachment"
            : undefined;

      return {
        filename: attachment.filename,
        content: Buffer.from(attachment.content, "base64"),
        contentType: attachment.contentType,
        cid: attachment.cid,
        contentDisposition,
        encoding: "base64",
      };
    });

    // input.from lets a caller send as any of the account's own aliases/additional
    // addresses rather than always the one Bridge happens to be logged in as — Proton's
    // outgoing MTA accepts any address verified on the account regardless of Bridge's
    // login identity. Only validated for shape here; an address not on the account is
    // rejected by Proton at send time, same as it would be from any other mail client.
    const fromAddress = input.from && isValidEmail(input.from) ? input.from : this.config.smtp.username;
    // Inside the quoted display name a backslash would escape the closing quote and let the rest of the
    // header out of it, so both characters are dropped.
    const fromName = input.fromName ? sanitizeHeader(input.fromName).replace(/["\\]/g, "") : undefined;
    const subject = sanitizeHeader(input.subject);
    const replyTo = input.replyTo ? sanitizeHeader(input.replyTo) : undefined;
    const messageId = input.messageId
      ? sanitizeHeader(input.messageId)
      : `<${randomUUID()}@protonmail.local>`;
    const inReplyTo = input.inReplyTo ? sanitizeHeader(input.inReplyTo) : undefined;
    const references = Array.isArray(input.references)
      ? input.references.map((reference) => sanitizeHeader(reference))
      : input.references
        ? sanitizeHeader(input.references)
        : undefined;
    const from = fromName
      ? `"${fromName}" <${fromAddress}>`
      : fromAddress;

    const unsafeHtmlAllowed = parseBooleanEnv("PROTONMAIL_ALLOW_UNSAFE_HTML", false);
    if (input.sanitizeHtml === false && !unsafeHtmlAllowed) {
      logger.warn(
        "sanitizeHtml=false was suppressed because PROTONMAIL_ALLOW_UNSAFE_HTML is not true.",
        "SMTPService",
      );
    }
    const shouldSanitize = (input.sanitizeHtml !== false || !unsafeHtmlAllowed)
      && (input.isHtml || input.htmlBody !== undefined);
    // Plain-text case (isHtml false, no htmlBody supplied): derive an html
    // alternative from the same text instead of sending text-only — see
    // plainTextToHtml's comment. Already escaped, so it's excluded from
    // shouldSanitize above (sanitizing it again would be a no-op anyway).
    const htmlContent = input.htmlBody ?? (input.isHtml ? input.body : (input.body ? plainTextToHtml(input.body) : undefined));
    const sanitizedHtml = shouldSanitize && htmlContent
      ? this.sanitizeHtmlContent(htmlContent)
      : htmlContent;

    // Sanitization can legitimately reduce a body to nothing (e.g. it was only a
    // <script> tag or other disallowed markup with no surviving visible text).
    // If we let that through, applySignature treats an empty htmlBody as "leave
    // unchanged" so it's never restored, and `text` below falls back to undefined
    // because isHtml is true — the result is a completely blank send with no
    // warning to the caller. Fail loudly instead so the caller can fix their input.
    if (input.isHtml && shouldSanitize && htmlContent && !sanitizedHtml?.trim()) {
      throw new Error(
        "The email body was empty after removing disallowed HTML content (scripts, unsafe markup). Provide plain text or valid HTML content.",
      );
    }

    const signed = applySignature(input.body, sanitizedHtml, input.appendSignature);
    // The note this address adds to what it sends while an automatic reply is active (a mail that opts out of the
    // signature opts out of this too).
    const note = (input.appendOutgoingNote ?? input.appendSignature) === false ? undefined : this.outgoingNoteProvider?.();
    const finalBody = note ? `${signed.body}\n\n${note}` : signed.body;
    const finalHtml = note && signed.htmlBody ? `${signed.htmlBody}<br><br>${escapeHtml(note).replace(/\n/g, "<br>")}` : signed.htmlBody;

    // When isHtml is true and the caller didn't supply a separate htmlBody, input.body IS the
    // HTML source — the normal send_email/reply/forward/send_draft shape when an agent
    // supplies HTML. finalBody is that same raw, PRE-sanitization HTML (applySignature only
    // appends a signature; it doesn't sanitize), so using it as the text/plain part put
    // whatever sanitizeHtmlContent had just stripped (script tags, javascript: URIs) back into
    // the message verbatim, and showed literal HTML markup to any plain-text-preferring
    // client. Only this case needs a real conversion; when htmlBody was supplied separately,
    // input.body is genuine author-provided plain text and must be left exactly as before.
    const isRawHtmlBody = Boolean(input.isHtml) && input.htmlBody === undefined;
    const textBody = isRawHtmlBody ? htmlToMarkdown(finalHtml) : finalBody;

    return {
      from,
      to: input.to.join(", "),
      cc: input.cc?.join(", "),
      bcc: input.bcc?.join(", "),
      subject,
      text: finalHtml ? textBody : (input.isHtml ? undefined : finalBody),
      html: finalHtml,
      replyTo,
      inReplyTo,
      references,
      messageId,
      attachments,
      icalEvent: input.icalEvent,
      priority: input.priority ?? "normal",
      // Requests an MDN (read receipt) from the recipient's mail client — most
      // clients ask the user before honoring it, this is a request not a guarantee.
      headers:
        input.requestReadReceipt || input.headers
          ? { ...(input.requestReadReceipt ? { "Disposition-Notification-To": fromAddress } : {}), ...(input.headers ?? {}) }
          : undefined,
    };
  }
}

// Timers nodemailer runs only until the session is set up, so no message data can have gone out when one fires.
const SETUP_TIMEOUTS = new Set(["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"]);

// Whether a failed send may still have been delivered. An error that came back from the server as a rejection (a
// response code), or before the message was handed over (login, recipients, connecting), means it was not. A timeout,
// a dropped connection or a reset after the data command means nobody knows: sending again could deliver twice.
export function sendOutcomeIsUnknown(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details = error as Error & { code?: string; command?: string; responseCode?: number; syscall?: string; timeoutType?: string };
  if (typeof details.responseCode === "number" && details.responseCode >= 400) return false;
  if (details.code === "EAUTH" || details.code === "EENVELOPE" || details.code === "EDNS") return false;
  // nodemailer also reports a socket timeout or reset in the middle of DATA as command "CONN", so that alone proves
  // nothing: only a failed connect() or a set-up timer does.
  if (details.command === "CONN" && (details.syscall === "connect" || SETUP_TIMEOUTS.has(details.timeoutType ?? ""))) return false;
  if (error.message.startsWith("Timed out after")) return true;
  const afterData = typeof details.command === "string" && /^DATA/i.test(details.command);
  return afterData || /closed unexpectedly|socket|ETIMEDOUT|ECONNRESET|EPIPE|timed? ?out|reset/i.test(`${details.code ?? ""} ${error.message}`);
}
