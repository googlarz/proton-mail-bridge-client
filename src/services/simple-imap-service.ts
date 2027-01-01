import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { assessMail, authVerdict } from "../utils/mail-security.js";
import { assertAttachmentBudget, attachmentLimit, attachFolderHelp } from "../utils/attachment-files.js";
import { optionalEnv } from "../utils/env.js";
import { existsSync, mkdirSync, realpathSync, lstatSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep as pathSeparatorOfSystem } from "node:path";
import { ImapFlow, type FetchMessageObject, type ListResponse, type SearchObject } from "imapflow";
import type { ParsedMail } from "mailparser";
import { parseMail } from "../utils/parse-mail.js";
import { recordImported } from "../utils/imported-mail.js";
import { findPdfBrowser, type PdfRenderDeps, renderPdf } from "../utils/html-pdf.js";
import { renderPrintableHtml } from "../utils/mail-print.js";
import { assemblePrintableThread, excludedFolderKind, type LoadedMessage, type ThreadCandidate, type ThreadCopy } from "../utils/thread-print.js";
import type {
  AttachmentContentResult,
  BulkMatchCriteria,
  BulkOperationResult,
  EmailAttachmentInput,
  EmailDetail,
  EmailSummary,
  FolderInfo,
  GetEmailsInput,
  MailboxChange,
  MailboxSyncCheckpoint,
  ProtonMailConfig,
  RemoteDraftRef,
  SearchEmailsInput,
  SenderFrequency,
  SyncEmailsInput,
} from "../types/index.js";
import {
  classifyAttachment,
  createEmailId,
  dedupeEmails,
  extractAttachments,
  parseMessageIds,
  isSelfAddress,
  isTextLikeMimeType,
  mimeHeaderString,
  mapEnvelopeAddresses,
  mapParsedAddresses,
  labelMatchesFolder,
  matchesLocalSearchFilters,
  matchesNonAsciiCriteria,
  splitNonAsciiCriteria,
  DEFAULT_INDEX_BODY_CHARS,
  InvalidArgumentError,
  decodeAttachmentText,
  isPathInside,
  normalizeLimit,
  optionalBoolean,
  optionalNumber,
  htmlToMarkdown,
  shortenLongLinks,
  redactInlineData,
  parseEmailId,
  previewText,
  sanitizeFileName,
  sortEmailsByNewest,
  stripHtmlToText,
  summarizeCalendarText,
  trimSlashes,
} from "../utils/helpers.js";
import { addDays, isInRange, localDay, parseDateRange } from "../utils/dates.js";
import { logger, type Logger } from "../utils/logger.js";
import { ensureAccountIdentityMatches } from "../utils/account-identity.js";
import { tlsOptionsFor } from "../utils/tls.js";
import { PDF_JOB_GRACE_MS, DEFAULT_PDF_MAX_MB, DEFAULT_PDF_MAX_PAGES, extractPdfText, formatPdfPages, looksLikePdf, PdfTextError } from "../utils/pdf-text.js";
import { extractOfficeTextAsync, OFFICE_EXTRACTION_TIMEOUT_MS, officeKind, OfficeTextError, type OfficeKind } from "../utils/office-text.js";
import { OCR_MAX_PDF_PAGES, OcrError, ocrImageExtension, runOcr } from "../utils/ocr.js";
import { describeImapError, isLikelyAuthenticationError, isLikelyCertificateError, isLikelyConnectionError, isLikelyTlsMismatchError } from "./imap-errors.js";
import { writeFileNoFollow, writeFileUnique } from "../utils/safe-write.js";
import { withFileLock } from "../utils/file-lock.js";
import { HeldMessages, identityKeys, identityOf, type MoveIdentity } from "../utils/move-identity.js";
import { isInsideServerState } from "../utils/server-state-paths.js";
export { describeImapError, isLikelyAuthenticationError, isLikelyCertificateError, isLikelyConnectionError, isLikelyTlsMismatchError };

const FETCH_SUMMARY_QUERY = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  size: true,
  bodyStructure: true,
  labels: true,
} as const;

const FETCH_DETAIL_QUERY = {
  ...FETCH_SUMMARY_QUERY,
  source: true,
} as const;

// Non-enumerable, so the (large) sweep never shows up in a tool's JSON output or in a persisted checkpoint.
function attachFlagSweep(checkpoint: MailboxSyncCheckpoint, sweep: MailboxSyncCheckpoint["flagSweep"], readAt: number): void {
  Object.defineProperty(checkpoint, "readAt", { value: readAt, enumerable: false });
  if (sweep) Object.defineProperty(checkpoint, "flagSweep", { value: sweep, enumerable: false });
}

// The file name a batch save of a whole thread gives an attachment: the day it was sent (UTC), the sender's address up to the @
// (cut to file-name safe characters), then the original name. Mail data, so every part is sanitised.
export function datedAttachmentName(date: Date | string | undefined, from: string | undefined, filename: string): string {
  const parsed = date ? new Date(date) : undefined;
  const day = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : "undated";
  const sender = (from ?? "").split("@")[0].replace(/[^A-Za-z0-9._+-]+/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, 40) || "unknown";
  return sanitizeFileName(`${day}_${sender}_${filename}`, "attachment");
}

// A folder name inside an id may already be percent-encoded, and encoding the whole id again gave names like
// "Folders%252FNews%252F...". Decode first, then encode once: a plain id keeps the name it always had.
export function attachmentDirName(emailId: string): string {
  let decoded = emailId;
  try {
    decoded = decodeURIComponent(emailId);
  } catch {
    // not percent-encoded
  }
  return encodeURIComponent(decoded);
}

const FLAG_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const FLAG_SWEEP_MAX_MESSAGES = 30_000;

const FETCH_INDEX_QUERY = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  size: true,
  bodyStructure: true,
} as const;

// Indexing needs the message source to populate preview/attachmentText for FTS body
// search — collectFolderForIndex previously used FETCH_INDEX_QUERY (no source), so
// every indexed message's preview and attachmentText silently stayed undefined and
// search_indexed_emails' body search always returned nothing.
// Header fields that mark one-way automated/bulk mail. Fetched via HEADER.FIELDS inside the
// same FETCH as the index detail query (no extra round-trip) so the index can tell
// transactional senders (order confirmations, receipts) apart from humans even when the
// address itself carries no no-reply marker — the local-part regex in the index service
// could never see those, which left ~68% of a live mailbox's threads "pending on you".
const AUTOMATED_SIGNAL_HEADER_FIELDS = [
  "List-Unsubscribe",
  "List-Id",
  "Precedence",
  "Auto-Submitted",
  "X-Auto-Response-Suppress",
  "X-Autoreply",
  "X-Loop",
];

// Proton delivers mail addressed to any of the account's aliases/additional addresses
// into the same single IMAP mailbox, so there was previously no way to tell which of
// the user's own addresses a given message actually arrived at. Delivered-To (Proton's
// own stamped header) carries that. Folded into the same FETCH as the automated-signal
// headers above — no extra round-trip.
const DELIVERED_TO_HEADER_FIELD = "Delivered-To";

const FETCH_INDEX_DETAIL_QUERY = {
  ...FETCH_INDEX_QUERY,
  headers: [...AUTOMATED_SIGNAL_HEADER_FIELDS, DELIVERED_TO_HEADER_FIELD],
  source: true,
} as const;

const MAX_ATTACHMENT_TEXT_BYTES = 512_000;

// Document text stored in the index per attachment and per message (PROTONMAIL_INDEX_ATTACHMENTS), and the tighter
// PDF bounds used while syncing, so one large document cannot hold a sync up for long.
const INDEX_DOCUMENT_TEXT_MAX_CHARS = 8_000;
const INDEX_MESSAGE_DOCUMENT_TEXT_MAX_CHARS = 32_000;
const INDEX_PDF_MAX_PAGES = 20;
const INDEX_PDF_TIMEOUT_MS = 10_000;
const INDEX_MESSAGE_DOCUMENT_LIMIT = 8;
const INDEX_MESSAGE_DOCUMENT_BYTES = 25 * 1024 * 1024;
const INDEX_MESSAGE_DOCUMENT_MS = 30_000;

function attachmentSummary(attachment: AttachmentContentResult["attachment"]): AttachmentContentResult["attachment"] {
  return {
    id: attachment.id,
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.size,
    disposition: attachment.disposition,
    cid: attachment.cid,
    checksum: attachment.checksum,
    isInline: attachment.isInline,
    kind: attachment.kind,
    isCalendarInvite: attachment.isCalendarInvite,
    isSignature: attachment.isSignature,
  };
}
// searchEmails' local-filter branch batches its detail fetch independently of the
// caller's result `limit` (see the comment above that loop) — this is the floor on
// each network batch so a small limit (e.g. 1) can't degrade into one `fetch` call
// per candidate.
// Newest candidates examined when a non-ASCII criterion has to be verified locally.
const NON_ASCII_SCAN_CAP = 500;
// A count with a local-only filter (hasAttachment, senderDomain...) must fetch every candidate, because the
// server cannot evaluate it. Beyond this many, only the newest are checked and the count is marked approximate.
const LOCAL_FILTER_COUNT_SCAN_CAP = 5000;
export const SEARCH_FILTER_BATCH_SIZE = 50;
// A healthy IMAP IDLE blocks until a mailbox change or the requested timeout.
// If client.idle() returns faster than this with no events, IDLE never actually
// engaged (e.g. imapflow's `idling` flag stuck true after Proton Bridge ended
// the session server-side) and we must recover instead of busy-spinning.
const MIN_HEALTHY_IDLE_MS = 500;

// The IDLE watcher shares the ONE IMAP connection with every other operation and holds
// the mailbox lock for its whole idle period (up to idleMaxSeconds, default 30 s). Any
// other operation needing the lock used to simply wait that out — measured live: a search
// in a single folder took 26-31 s instead of 1-2 s, and a search over 9 folders (one lock
// per folder, each queued behind a fresh IDLE) never finished within 170 s, vs 6 s with
// IDLE off. So an operation waiting for the lock makes the watcher yield: the watcher
// polls for waiters and breaks IDLE as soon as there is one, and if the graceful break
// does not release the lock within IDLE_YIELD_FORCE_MS it drops the connection instead.
const IDLE_YIELD_POLL_MS = 50;
const IDLE_YIELD_FORCE_MS = 3_000;
// A command the server never answers keeps the mailbox lock: reads have no time limit of their own, and a write waiting
// for its turn fails without dropping anything until imapflow's five minute socket timeout. Judged by silence on the
// connection, not by duration, so a long sync is not cut off.
const HOLDER_SILENCE_LIMIT_MS = 120_000;
// A fast, event-less idle() return isn't on its own proof of a stuck connection —
// imapflow's preCheck/DONE mechanism is *designed* to interrupt an active IDLE the
// instant any other command needs the same shared connection (a foreground tool
// call, background sync's periodic collectEmailsForIndex, ...), and that legitimate
// interruption looks identical from here: no events, near-instant return. Forcing a
// full disconnect on every one of those — as a single fast return used to — turns
// ordinary connection sharing into a reconnect storm, which is what was actually
// producing the "Connection not available" races elsewhere in this file. Only
// escalate to a real disconnect after several fast/event-less returns *in a row*,
// which is what the originally-observed stuck-idle incident (a busy-spin burning a
// full CPU core for days) actually looked like.
const MAX_CONSECUTIVE_FAST_IDLE_RETURNS = 5;
// Grace period past timeoutMs before waitForMailboxChanges' own hard timeout
// fires — see the comment at its Promise.race for why a caller-side timeout
// can't rely on imapflow's graceful preCheck break alone.
const HARD_IDLE_TIMEOUT_GRACE_MS = 5_000;
// bulkUpdateLabels/bulkMove have no per-item bound: a single IMAP round trip
// wedged behind the perpetual IDLE watcher's connection churn (see
// MAX_CONSECUTIVE_FAST_IDLE_RETURNS above) can hang the *entire* batch
// forever — reported live as a 104-email bulk_update_labels call whose
// tools/call response never arrived at all, not merely a slow one. Bound
// each item so a stuck one becomes a reported per-item failure instead of an
// unrecoverable hang, and force a reconnect so the item after it gets a
// fresh, healthy connection rather than retrying the same wedged one.
export const BULK_ITEM_TIMEOUT_MS = 30_000;
// Single-item IMAP operations (get/mark/star/move/delete/flag/label a single
// email) previously had no bound at all, unlike their bulk counterparts —
// the same wedged-connection hang described above applies just as much to a
// lone get_email_by_id or move_email call, just with no batch around it to
// report a per-item failure for. Reuse BULK_ITEM_TIMEOUT_MS directly for
// these rather than introducing a second near-identical constant.
// Cheap, simple bound on messageCache growth: a long-lived server process
// paging through years of mail (getEmails/searchEmails/collectFolderForIndex
// all insert into this cache) would otherwise grow it without limit. FIFO
// eviction (Map preserves insertion order) approximates LRU well enough for
// a bound, without the complexity of tracking last-read time.
const MAX_MESSAGE_CACHE_SIZE = 5000;
// getFolders() previously only ever refreshed via another mutation
// invalidating this.folderCache — a folder/label created or renamed from
// outside this process (webmail, another client) never surfaced until
// something here happened to clear the cache. A short TTL bounds that
// staleness without turning every call into a network round trip.
const FOLDER_CACHE_TTL_MS = 5 * 60_000;
// Same reasoning as BULK_ITEM_TIMEOUT_MS, for the single-command bulk paths
// (bulkMove's one messageMove over the whole uid set) — longer because one
// legitimate call covering many messages can reasonably take longer than a
// single-email round trip.
const BULK_BATCH_TIMEOUT_MS = 60_000;
// How long an operation waits for its changes to reach the local index.
const INDEX_WAIT_MS = 5_000;
/** How long a move with an unknown outcome is still distrusted after its connection closed. */
const LOST_MOVE_EXPIRY_MS = 5 * 60_000;
/** A turn is bounded by its own timeouts, so a move-guard lock this old belongs to a stuck or unrelated process. */
const MOVE_LOCK_MAX_HELD_MS = 5 * 60_000;
// resolveMessageLabels runs on every single-email read (get_email_by_id/
// get_emails_by_ids), not a bulk operation — a much tighter per-folder
// timeout than BULK_ITEM_TIMEOUT_MS, plus an overall budget so a handful of
// slow folders can't add up to an unreasonable wait on what's meant to be a
// single-message fetch.
const LABEL_RESOLVE_PER_FOLDER_TIMEOUT_MS = 5_000;
const LABEL_RESOLVE_BUDGET_MS = 15_000;
// All folder lookups of one conversation export together.
const LOCATE_BUDGET_MS = 20_000;
// Deliberately not phrased like a generic integrity/checksum failure (that's
// EMAIL_ID_INVALID_MESSAGE's job in helpers.ts, for a genuinely corrupted
// id) — this is a *different* failure mode: the id's folder+uid are
// internally consistent and correctly formed, they just no longer identify
// a real message, because the mailbox they were minted against was
// recreated (full recreation, some migration scenarios) between then and
// now. "Stale index, re-sync" undersold the risk here: re-syncing doesn't
// make the *old* id valid again, it can only mint new, current ones — the
// old one must never be silently honored against the new generation.
// Exported so index.ts's bulk-operation resolution path (getBulkNotFoundEmailIds)
// can report a stale-generation id with the exact same wording a single-message
// mutation would raise via assertMailboxUidValidity, rather than drifting into
// two subtly different phrasings for what is the same underlying failure.
export const UID_VALIDITY_MISMATCH_ERROR =
  "This email reference is from before the mailbox changed (folder was recreated or migrated) and no longer points to a valid message. Re-fetch the email (e.g. via search_emails or get_emails) to get a current reference.";

function isoDate(value: Date | string | undefined): string | undefined {
  const at = value === undefined ? NaN : new Date(value).getTime();
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

// Proton Bridge exposes "views" over mail that already lives in a real folder: All Mail
// (every message), Labels/* (a message per label it carries) and Starred. A search over
// "every folder" that includes them scans the same messages several times — measured live
// on a 28k-message INBOX / 57k All Mail mailbox: All Mail and Labels/gmail alone were 12 s
// of a 19 s search and inflated `totalMatched` to 165k for ~60k distinct messages. Every
// message lives in exactly one real folder, so the real folders cover everything.
export function isVirtualMailView(entry: { path: string; specialUse?: string }): boolean {
  return (
    entry.path.startsWith("Labels/") ||
    entry.path === "All Mail" ||
    entry.specialUse === "\\All" ||
    entry.path === "Starred" ||
    entry.specialUse === "\\Flagged"
  );
}

// UID order does not track date order (e.g. after a cross-provider import), so picking
// the target subset by UID (slice(-limit)) can silently drop the newest messages. This
// picks by INTERNALDATE instead. See GitHub issue #6.
// Folder names that are Proton's own, whatever the server says about them.
const RESERVED_FOLDER_NAMES: ReadonlySet<string> = new Set([
  "inbox", "drafts", "sent", "sent mail", "trash", "deleted messages", "spam", "junk", "archive",
  "all mail", "starred", "folders", "labels",
]);

const BULK_MATCH_FIELDS = ["from", "subject", "text", "since", "before", "isRead", "isStarred", "sizeLarger", "sizeSmaller"] as const;

// A bulk `match` selects messages to act on, so it must say what to select. A match with no usable criterion
// ({}, a misspelled field, an empty string) used to fall back to IMAP "ALL" and resolve to every message in
// the folder. Values arrive as the client sent them ("false", "1000"), so they are read here, not assumed.
export function normalizeBulkMatch(match: BulkMatchCriteria, folder: string): SearchEmailsInput {
  const raw = match as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => !(BULK_MATCH_FIELDS as readonly string[]).includes(key) && raw[key] !== undefined);
  if (unknown.length > 0) {
    throw new InvalidArgumentError(`Unknown match field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Valid fields: ${BULK_MATCH_FIELDS.join(", ")}.`);
  }
  const text = (key: string): string | undefined => {
    const value = raw[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new InvalidArgumentError(`match.${key} must be a string.`);
    return value.trim() || undefined;
  };
  const input: SearchEmailsInput = {
    folder,
    from: text("from"),
    subject: text("subject"),
    query: text("text"),
    dateFrom: text("since"),
    dateTo: text("before"),
    isRead: optionalBoolean(raw.isRead),
    isStarred: optionalBoolean(raw.isStarred),
    sizeLarger: optionalNumber(raw.sizeLarger, 0, Number.MAX_SAFE_INTEGER),
    sizeSmaller: optionalNumber(raw.sizeSmaller, 0, Number.MAX_SAFE_INTEGER),
  };
  const given = [input.from, input.subject, input.query, input.dateFrom, input.dateTo, input.isRead, input.isStarred, input.sizeLarger, input.sizeSmaller];
  if (given.every((value) => value === undefined)) {
    throw new InvalidArgumentError(
      `match needs at least one criterion (${BULK_MATCH_FIELDS.join(", ")}); with none it would select every message in the folder.`,
    );
  }
  return input;
}

// A thread operation looks up every message whose Message-ID or References contains this value, and then
// moves, deletes or flags them. IMAP HEADER search is a substring match (RFC 3501), so a value like "@" or
// "ab" matches far more than one conversation. A real Message-ID is "<local@domain>" (the brackets may have
// been dropped by the caller): no whitespace, no angle brackets inside, an "@" with something on both sides.
export function validateThreadMessageId(value: string): string {
  const trimmed = (value ?? "").trim();
  const inner = trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
  if (inner.length < 3 || inner.length > 500 || /[\s<>]/.test(inner)) {
    throw new InvalidArgumentError("messageId must be a Message-ID such as <abc123@mail.example>.");
  }
  const at = inner.lastIndexOf("@");
  if (at < 1 || at === inner.length - 1) {
    throw new InvalidArgumentError("messageId must be a Message-ID such as <abc123@mail.example>.");
  }
  return trimmed.startsWith("<") ? trimmed : `<${trimmed}>`;
}

// Reserve time for writes. Only the read-only scan races the timer: a late
// resolution must never continue into a mutation after the request returned.
// An MCP client usually waits 60 s: no write starts after 50 s, and each write's own wait ends by 58 s (the reconnect after a stall can add a little).
const THREAD_SCAN_BUDGET_MS = 40_000;
const THREAD_WRITE_DEADLINE_MS = 50_000;
const THREAD_HARD_STOP_MS = 58_000;
const THREAD_SCAN_TIMEOUT = "Thread search timed out.";
// Searched first: where a conversation almost always is, so a slow mailbox still finds it.
// Spam too: that is where a mail reusing someone's Message-ID sits.
const THREAD_FIRST_ROLES = ["\\Inbox", "\\Sent", "\\Archive", "\\Trash", "\\Junk"];

interface ThreadMatch {
  folder: string;
  uid: number;
  emailId: string;
  uidValidity?: string;
}

/** A message whose own Message-ID is the one a thread was asked for by; `message` is what tells it from another, once read. */
interface ThreadOwner {
  folder: string;
  uid: number;
  message?: string;
}

interface ThreadReport {
  incomplete?: true;
  searchErrors?: string[];
  note?: string;
}

// Copies of one message differ in size and arrival time (the Sent copy and a mailing list's echo, a second delivery
// through an alias), and a list puts its tag in the subject. A mail reusing someone's Message-ID shows another sender or subject.
function threadIdentity(envelope: { subject?: string; from?: Array<{ address?: string }> }): string {
  const subject = (envelope.subject ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const bare = subject.replace(/^(?:\s*(?:(?:re|fwd?|aw|odp) ?:|\[[^[\]]{1,80}\]))+/, "").trim();
  return JSON.stringify([envelope.from?.[0]?.address?.toLowerCase() ?? "", bare || subject]);
}

// How long one write may still be waited on: its usual limit, cut to what is left of the client's patience.
function threadWriteTimeout(writeDeadline: number): number {
  const hardStop = writeDeadline + THREAD_HARD_STOP_MS - THREAD_WRITE_DEADLINE_MS;
  return Math.max(1, Math.min(BULK_ITEM_TIMEOUT_MS, hardStop - Date.now()));
}

function checkThreadDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw new Error("Thread operation timed out before the write.");
}

function copyUidNote(unmapped: number): ThreadReport {
  return unmapped ? { note: `${unmapped} move(s) acknowledged without a COPYUID mapping; destination UIDs are unknown.` } : {};
}

// What a move into one folder has to respect. `held` is set for Trash and Drafts only.
interface MoveGuard {
  target: string;
  /** What the target already holds; absent when a second copy there does no harm. */
  held?: HeldMessages;
  /** What this operation has since moved there. */
  sent: HeldMessages;
  /** Keys of the messages this operation sent there without a success. */
  unsure: Set<string>;
  /** The same across operations, for moves whose outcome is not known: they may still complete. */
  lost: Map<string, LostMove>;
}

/** A move whose outcome is not known, with the connection that carried it. */
interface LostMove {
  message: MoveIdentity;
  client: ImapFlow;
}

/** A call that stops waiting at some point; a change it has not sent by then must not be sent later. */
interface CallScope {
  expired: boolean;
  outer?: CallScope;
  /** The connection the call's mailbox operation is queued for, or (`holding`) running on. */
  client?: ImapFlow;
  holding?: boolean;
}

const normalizeFolderPath = (path: string): string => trimSlashes(path.trim()).trim().toLowerCase();

const alreadyThereNote = (folder: string): string =>
  `Already in ${folder} (same message), so it was not moved there again: Proton Bridge would delete it for good. Nothing to retry.`;
const unconfirmedNote = (folder: string): string =>
  `Not moved: ${folder} may already hold this message (same Message-ID, or size and date), but it cannot be confirmed to be the same one. If it is, Proton Bridge would delete it for good on a second move. Compare the two, and move it in a Proton app if needed.`;
const twinNote = (source: string, folder: string): string =>
  `Not moved: it stays in ${source}. Another message from ${source} identical to it (same Message-ID, or size and date) went to ${folder}, and Proton Bridge could delete for good what it is given twice. Move it in a Proton app if needed.`;
const unsureNote = (folder: string): string =>
  `Not moved: an earlier move of the same message into ${folder} did not complete and may still do so. Check ${folder}; if it is not there, try again in a few minutes.`;

function threadMoveNotes(unmapped: number, alreadyInTarget: number, folder: string | undefined): ThreadReport & { alreadyInTarget?: number } {
  if (!alreadyInTarget || !folder) return copyUidNote(unmapped);
  const note = [copyUidNote(unmapped).note, `${alreadyInTarget} message(s): ${alreadyThereNote(folder)}`].filter(Boolean).join(" ");
  return { alreadyInTarget, note };
}

function describeThreadFailure(folder: string, uid: number, error: unknown): string {
  return `${folder} uid ${uid}: ${error instanceof Error ? error.message : String(error)}`;
}

function assertThreadBatchSize(count: number, max: number | undefined): void {
  if (max !== undefined && count > max) {
    throw new Error(`The thread has ${count} messages, which exceeds the limit of ${max} (maxBatchSize). Nothing was changed; raise maxBatchSize to act on all of them.`);
  }
}

export function pickNewestUids(dated: { uid: number; date: number }[], limit: number): number[] {
  return [...dated]
    .sort((a, b) => b.date - a.date)
    .slice(0, limit)
    .map((entry) => entry.uid);
}

export interface FolderSyncPlan {
  folder: string;
  strategy: MailboxSyncCheckpoint["strategy"];
  changed: boolean;
  startUid?: number;
  endUid?: number;
  highestKnownUid: number;
  backfilledToUid?: number;
  folderObservedEmpty?: boolean;
  incrementalResumeUid?: number;
  // True for the bounded forward catch-up of newly arrived mail after backfill. That
  // pass never looks at older UIDs, so it must not reset the history-reconcile clock.
  catchUp?: boolean;
}

// The value to persist as lastFullSyncAt, which doubles as the history-reconcile clock.
// Only a pass that actually walked history moves it: a no-op pass did nothing, and a new-
// mail catch-up never re-examines older UIDs — with a steady trickle of new mail, letting
// catch-ups reset it would postpone the reconcile forever.
export function nextLastFullSyncAt(
  plan: Pick<FolderSyncPlan, "strategy" | "changed" | "catchUp">,
  previous: string | undefined,
  syncedAt: string,
): string | undefined {
  return plan.strategy === "full" && plan.changed && !plan.catchUp ? syncedAt : previous;
}

// How long a fully backfilled folder goes without a history re-walk before the next
// full sync starts one (see the "Nothing new" branch of planFolderSync).
const RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function planFolderSync(input: {
  folder: string;
  exists: number;
  uidNext?: number;
  uidValidity?: string;
  full: boolean;
  limit: number;
  checkpoint?: MailboxSyncCheckpoint;
  now?: number;
}): FolderSyncPlan {
  const uidNext = input.uidNext ?? 1;
  const highestKnownUid = Math.max(0, uidNext - 1);

  if (input.exists === 0 || highestKnownUid === 0) {
    return {
      folder: input.folder,
      strategy: "empty",
      changed: false,
      highestKnownUid,
      // Only a genuine server-reported exists === 0 means the mailbox is
      // actually empty — highestKnownUid === 0 alone (uidNext missing/1)
      // isn't proof of that, so it must not trigger index cleanup on its own.
      folderObservedEmpty: input.exists === 0,
    };
  }

  if (input.full) {
    // Without backfill, every full:true call recomputed the same "newest N
    // UIDs" window from scratch, so repeated calls could never reach
    // anything older — found live: two consecutive full syncs of a
    // 22k-message folder both fetched the identical top 500 UIDs, and the
    // other ~22k older messages were permanently unreachable. Continue from
    // where the last full/backfill call left off instead, walking the
    // window backward through history one call at a time.
    const uidValidityMatches =
      !input.checkpoint?.uidValidity || !input.uidValidity || input.checkpoint.uidValidity === input.uidValidity;
    const priorFloor = uidValidityMatches ? input.checkpoint?.backfilledToUid : undefined;
    const priorHighest = input.checkpoint?.highestUid ?? 0;
    const catchUpCursor = input.checkpoint?.incrementalResumeUid;
    // Bounded catch-up of the new range, walked forward with the same
    // incrementalResumeUid cursor the incremental path uses. This used to jump
    // straight to the newest `limit` UIDs and then move highestUid to the top, so
    // a large arrival (checkpoint 100, server at 1100, limit 50) silently left
    // UIDs 101..1050 out of the index for good. highestUid only advances once the
    // window reaches the top (see the reachesTop handling in syncFolder).
    const catchUpPlan = (floor: number): FolderSyncPlan => {
      const startUid = Math.max(1, catchUpCursor !== undefined && catchUpCursor >= priorHighest ? catchUpCursor + 1 : priorHighest + 1);
      const endUid = Math.min(highestKnownUid, startUid + input.limit - 1);
      return {
        folder: input.folder,
        strategy: "full",
        changed: true,
        startUid,
        endUid,
        highestKnownUid,
        backfilledToUid: floor,
        incrementalResumeUid: endUid === highestKnownUid ? undefined : endUid,
        catchUp: true,
      };
    };

    if (priorFloor !== undefined && priorFloor <= 1) {
      // Already backfilled all the way back to UID 1 in a previous call.
      // History is fully covered, but full:true must still surface mail
      // that arrived *after* backfill completed — otherwise, once a folder
      // finishes backfilling, full:true silently stops discovering any new
      // mail forever, even as highestKnownUid keeps growing.

      // Deletions and flag changes on already-indexed mail are only ever noticed by
      // re-examining old UIDs, which forward fetching never does. So re-walk history
      // (bounded, `limit` UIDs per call, via the ordinary backfill cursor) when the last
      // history pass is over a day old, or the mailbox's message count changed with no
      // new mail to explain it. A due re-walk takes priority over the new-mail catch-up:
      // with a steady trickle of new mail every sync has "something new", so a catch-up
      // that always won would postpone the re-walk forever. The walk starts at the top,
      // so it covers new mail as well. Absent checkpoint fields never trigger it.
      const previousTotal = input.checkpoint?.total;
      const lastFullMs = input.checkpoint?.lastFullSyncAt ? Date.parse(input.checkpoint.lastFullSyncAt) : Number.NaN;
      const nowMs = input.now ?? Date.now();
      const reconcileDue = Number.isFinite(lastFullMs) && nowMs - lastFullMs > RECONCILE_INTERVAL_MS;
      const countChanged = previousTotal !== undefined && input.exists !== previousTotal;
      const historyWalk = (): FolderSyncPlan => {
        const reStartUid = Math.max(1, highestKnownUid - input.limit + 1);
        return {
          folder: input.folder,
          strategy: "full",
          changed: true,
          startUid: reStartUid,
          endUid: highestKnownUid,
          highestKnownUid,
          backfilledToUid: reStartUid,
        };
      };

      // (A catch-up already in progress finishes first: its cursor is only valid until
      // the window reaches the top.)
      if (reconcileDue && catchUpCursor === undefined) {
        return historyWalk();
      }

      if (highestKnownUid > priorHighest) {
        return catchUpPlan(priorFloor);
      }

      if (countChanged || reconcileDue) {
        return historyWalk();
      }
      return {
        folder: input.folder,
        strategy: "full",
        changed: false,
        highestKnownUid,
        backfilledToUid: priorFloor,
      };
    }

    // A history walk still in progress must not hide new mail either: at `limit` UIDs per
    // call a folder with a wide UID range takes days to reach UID 1. Nor may steady new mail
    // stall the walk, so the two take turns (a catch-up of several windows finishes first).
    // Only a walk moves lastFullSyncAt, so it equals lastSyncAt when the last pass walked.
    const walkedLast = input.checkpoint?.lastSyncAt === input.checkpoint?.lastFullSyncAt;
    const catchUpDue = catchUpCursor !== undefined || walkedLast;
    if (priorFloor !== undefined && priorHighest > 0 && highestKnownUid > priorHighest && catchUpDue) {
      return catchUpPlan(priorFloor);
    }

    const endUid = priorFloor !== undefined ? priorFloor - 1 : highestKnownUid;
    const startUid = Math.max(1, endUid - input.limit + 1);
    return {
      folder: input.folder,
      strategy: "full",
      changed: true,
      startUid,
      endUid,
      highestKnownUid,
      backfilledToUid: startUid,
    };
  }

  if (
    !input.checkpoint?.highestUid ||
    (input.checkpoint.uidValidity && input.uidValidity && input.checkpoint.uidValidity !== input.uidValidity)
  ) {
    return {
      folder: input.folder,
      strategy: "recent",
      changed: true,
      startUid: Math.max(1, highestKnownUid - input.limit + 1),
      endUid: highestKnownUid,
      highestKnownUid,
    };
  }

  if (highestKnownUid < (input.checkpoint?.highestUid ?? 0)) {
    return {
      folder: input.folder,
      strategy: "full",
      changed: true,
      startUid: Math.max(1, highestKnownUid - input.limit + 1),
      endUid: highestKnownUid,
      highestKnownUid,
    };
  }

  const overlap = Math.min(input.limit, Math.max(25, Math.min(100, Math.ceil(input.limit / 2))));
  const knownHighUid = input.checkpoint.highestUid ?? 0;
  // Undefined (not stored as null-ish 0) means "no catch-up in progress" — see the
  // backfilledToUid comment above for why this codebase maps SQLite NULL to
  // undefined rather than null for exactly this kind of cursor field.
  const resumeUid = input.checkpoint.incrementalResumeUid;

  if (resumeUid === undefined && highestKnownUid - knownHighUid <= input.limit) {
    // Fully caught up (or the gap is small enough to close in one call): the
    // established incremental behavior — re-fetch a small overlap window to catch
    // flag changes on already-seen messages, then fetch forward to the true top.
    const changed =
      highestKnownUid > knownHighUid ||
      uidNext !== (input.checkpoint.uidNext ?? uidNext) ||
      input.exists !== (input.checkpoint.total ?? input.exists);
    return {
      folder: input.folder,
      strategy: changed ? "incremental" : "incremental_window",
      changed,
      startUid: Math.max(1, Math.min(highestKnownUid, knownHighUid) - overlap + 1),
      endUid: highestKnownUid,
      highestKnownUid,
      // Keep the full-sync backfill floor. An incremental sync never walks history, so it
      // has no business resetting it — but the checkpoint is written from this plan, and
      // without the field it was stored as NULL. A background sync tick in the middle of
      // a full:true backfill then sent the next full call back to the newest UIDs, and on
      // a large folder the backfill never finished.
      backfilledToUid: input.checkpoint.backfilledToUid,
    };
  }

  // The gap between the checkpoint and the mailbox's current top UID is larger than
  // `limit` — e.g. after a long time offline or a large mail import. Previously this
  // branch fetched startUid:highestKnownUid unconditionally, so `limit` only ever
  // shrank the overlap, never bounded the actual range: a checkpoint at UID 1000 with
  // the server at UID 100000 could plan a 976:100000 fetch — ~99k messages parsed and
  // held in memory in one call regardless of `limit`. Fetch one limit-sized bounded
  // slice instead, and persist how far it reached as incrementalResumeUid so the next
  // call continues forward from there rather than re-planning the whole remaining gap.
  const startUid = resumeUid !== undefined ? resumeUid + 1 : Math.max(1, knownHighUid - overlap + 1);
  const endUid = Math.min(highestKnownUid, startUid + input.limit - 1);
  const reachesTop = endUid === highestKnownUid;
  return {
    folder: input.folder,
    strategy: "incremental",
    changed: true,
    startUid,
    endUid,
    highestKnownUid,
    incrementalResumeUid: reachesTop ? undefined : endUid,
    // Same as the incremental window above: carry the backfill floor through.
    backfilledToUid: input.checkpoint.backfilledToUid,
  };
}

function reportedRole(entry: ListResponse): string | undefined {
  if (entry.specialUseSource === "name" && (entry.specialUse === "\\Archive" || entry.specialUse === "\\Drafts")) return undefined;
  return entry.specialUse || undefined;
}

function mapFolder(entry: ListResponse, reportedRoles: Set<string>): FolderInfo {
  const noselect = entry.flags
    ? Array.from(entry.flags).some((f) => f.toLowerCase() === "\\noselect")
    : false;

  // Prefer the specialUse attribute reported by the server; fall back to name heuristics.
  let specialUse = reportedRole(entry);
  if (!specialUse) {
    const { path, name } = entry;
    if (path === "Sent" || path.endsWith("/Sent") || name === "Sent") specialUse = "\\Sent";
    else if (path === "Trash" || path.endsWith("/Trash") || name === "Trash") specialUse = "\\Trash";
    else if (path === "Drafts" || path === "INBOX.Drafts") specialUse = "\\Drafts";
    else if (path === "Spam" || path === "Junk" || name === "Spam" || name === "Junk") specialUse = "\\Junk";
    else if (path === "Archive" || path === "INBOX.Archive") specialUse = "\\Archive";
    else if (path === "INBOX" || name === "INBOX") specialUse = "\\Inbox";
    if (specialUse && reportedRoles.has(specialUse)) specialUse = undefined;
  }

  return {
    path: entry.path,
    name: entry.name,
    delimiter: entry.delimiter,
    specialUse,
    listed: entry.listed,
    subscribed: entry.subscribed,
    noselect,
    flags: [...entry.flags],
    messages: entry.status?.messages,
    unseen: entry.status?.unseen,
    uidNext: entry.status?.uidNext,
  };
}

// The header-derived fields of a parsed attachment, as strings (or undefined when absent). mailparser types them
// as strings, but a malformed message can hand over an object or an array; reducing them once here means
// classification, lowercasing, storing and filtering downstream never see anything else.
function attachmentHeaderStrings(attachment: NonNullable<ParsedMail["attachments"]>[number]): {
  filename: string | undefined;
  contentType: string | undefined;
  disposition: string | undefined;
  cid: string | undefined;
} {
  const text = (value: unknown) => mimeHeaderString(value) || undefined;
  return {
    filename: text(attachment.filename),
    contentType: text(attachment.contentType),
    disposition: text(attachment.contentDisposition),
    cid: text(attachment.cid),
  };
}

// mailparser structures several headers as objects rather than strings:
//   - from/to/cc/bcc/sender/reply-to/delivered-to/return-path/disposition-notification-to
//     -> { value: AddressEntry[], html, text }
//   - content-type/content-disposition/dkim-signature -> { value: string, params: Record<string,string> }
//   - list (merged from List-Unsubscribe/List-Id/etc.) -> a nested object, kept structured
//     since callers (e.g. the unsubscribe tool) need list.unsubscribe.url/.mail directly.
// A blind String(value) on any of these produces the literal string "[object Object]".
// Parses the raw HEADER.FIELDS Buffer imapflow returns for `headers: [...]` (one folded
// header per logical line) into an automated-mail verdict. Returns undefined when no header
// data was fetched at all, so a fetch path without headers never masquerades as "human".
export function detectAutomatedFromHeaders(headers: Buffer | undefined): boolean | undefined {
  if (!headers) {
    return undefined;
  }

  const unfolded = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim().toLowerCase();
    switch (name) {
      case "list-unsubscribe":
      case "list-id":
      case "x-auto-response-suppress":
      case "x-autoreply":
      case "x-loop":
        return true;
      case "precedence":
        if (value === "bulk" || value === "list" || value === "junk" || value === "auto_reply") {
          return true;
        }
        break;
      case "auto-submitted":
        if (value !== "no") {
          return true;
        }
        break;
    }
  }
  return false;
}

// Parses the same raw HEADER.FIELDS Buffer for the Delivered-To value — the address of
// the account's own alias/additional address the message was actually delivered to.
// A relayed message can carry more than one Delivered-To line (each hop may prepend its
// own); the first line is the most recently added, i.e. Proton's own delivery hop, so it
// is the one that reflects which of the account's addresses this message arrived at.
// Returns undefined when no header data was fetched, or the header wasn't present at all
// (a message with only one address on the account, or fetched before this field existed).
export function parseDeliveredToFromHeaders(headers: Buffer | undefined): string | undefined {
  if (!headers) {
    return undefined;
  }

  const unfolded = headers.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) {
      continue;
    }
    const name = line.slice(0, separator).trim().toLowerCase();
    if (name === "delivered-to") {
      const value = line.slice(separator + 1).trim().toLowerCase();
      return value ? value : undefined;
    }
  }
  return undefined;
}

export function mapHeaderValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => mapHeaderValue(item));
  }
  if (typeof value !== "object") {
    return String(value);
  }

  const obj = value as Record<string, unknown>;
  // Address-type header: prefer the readable "Name <addr>, Name2 <addr2>" text mailparser
  // already computed over the raw parsed array.
  if (typeof obj.text === "string" && Array.isArray(obj.value)) {
    return obj.text;
  }
  // content-type / content-disposition / dkim-signature: reconstruct a readable header string.
  if (typeof obj.value === "string" && obj.params && typeof obj.params === "object") {
    const params = Object.entries(obj.params as Record<string, unknown>)
      .map(([paramKey, paramValue]) => `${paramKey}=${String(paramValue)}`)
      .join("; ");
    return params ? `${obj.value}; ${params}` : obj.value;
  }
  // 'list' and any other unrecognized structured header: keep as a plain nested object
  // rather than stringifying it away — JSON.stringify renders it correctly downstream.
  return Object.fromEntries(
    Object.entries(obj).map(([nestedKey, nestedValue]) => [nestedKey, mapHeaderValue(nestedValue)]),
  );
}

// The ancestors of a folder path ("A/B/C" -> "A", "A/B") that are not in `known`. The top-level "Folders" and
// "Labels" containers are never counted: they are part of every Proton mailbox.
function missingParents(path: string, known: Set<string>): string[] {
  const parts = path.split("/");
  const missing: string[] = [];
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join("/");
    if (depth === 1 && (ancestor === "Folders" || ancestor === "Labels")) continue;
    if (!known.has(ancestor)) missing.push(ancestor);
  }
  return missing;
}

export class SimpleIMAPService {
  private client?: ImapFlow;
  private folderCache?: FolderInfo[];
  private folderCacheAt?: number;
  private guardedMoves: Promise<unknown> = Promise.resolve();
  private readonly callScope = new AsyncLocalStorage<CallScope>();
  // Per target folder, by its normalised path.
  private readonly lostMoves = new Map<string, Map<string, LostMove>>();
  private readonly closedAt = new WeakMap<ImapFlow, number>();
  private moveLockUnavailable = false;
  // What this process moved into Trash or Drafts, by target, source and identity: see moveGuarded.
  private readonly movedFrom = new Set<string>();
  // `held` is only what was read from the folder. `arriving` are the UIDs our own moves put there since: the listing is
  // only kept once a read shows them all, so a STATUS that lags behind a move cannot pass for "nothing changed".
  private readonly heldCache = new Map<string, { validity: string; next: number; count: number; held: HeldMessages; arriving: number[] }>();
  // The folder list WITHOUT the freshness of its message counts: paths, flags, special-use
  // roles. Every message mutation invalidates folderCache (the counts changed), but not
  // this — see getFolderStructure().
  private folderStructureCache?: FolderInfo[];
  private folderStructureAt?: number;
  private readonly messageCache = new Map<string, EmailSummary>();
  private changeSink?: (change: MailboxChange) => Promise<void>;
  private changesRecorded: Promise<void> = Promise.resolve();
  private lastSyncAt?: string;
  private lastIdleAt?: string;
  private lastIdleChangeAt?: string;
  private lastIdleEventCount?: number;
  private lastIdleError?: string;
  private _lastOpTs = 0;
  private _connectingPromise?: Promise<void>;
  private _connectingClient?: ImapFlow;
  // One running IDLE session per folder; later callers wait on it (see waitForMailboxChanges).
  private readonly _idleSession = new Map<
    string,
    Promise<{ folder: string; timeoutMs: number; checkedAt: string; changed: boolean; events: Array<Record<string, unknown>> }>
  >();
  // Operations currently waiting for the mailbox lock (see withMailbox); the IDLE watcher
  // yields while this is non-zero.
  private _pendingMailboxOps = 0;
  // Connections whose mailbox lock is held right now, by an operation or the IDLE watcher.
  private readonly lockedClients = new WeakSet<ImapFlow>();
  private consecutiveFastIdleReturns = 0;
  private identityChecked = false;
  // How export_email starts the browser for a PDF; replaced in tests.
  private pdfRenderDeps: PdfRenderDeps = {};

  // Lowered in tests.
  private holderSilenceMs = HOLDER_SILENCE_LIMIT_MS;

  constructor(
    private readonly config: ProtonMailConfig,
    private readonly log: Logger = logger,
    private readonly opDelayMs = 0,
  ) {}

  /** Called with every change the server confirmed, in order and while the folder is still locked. Must not reject. */
  setMailboxChangeSink(sink: (change: MailboxChange) => Promise<void>): void {
    this.changeSink = sink;
  }

  private reportChange(client: ImapFlow, change: Omit<MailboxChange, "folder" | "uidValidity">): void {
    const mailbox = client.mailbox || undefined;
    if (!this.changeSink || !mailbox) return;
    this.changesRecorded = this.changeSink({ folder: mailbox.path, uidValidity: mailbox.uidValidity?.toString(), ...change });
  }

  async connect(): Promise<void> {
    if (this.client?.usable) {
      return;
    }

    // Inflight-promise guard: if a connect() is already in progress, wait for
    // it rather than racing to create a second TCP connection (zombie guard).
    if (this._connectingPromise) {
      return this._connectingPromise;
    }

    this._connectingPromise = (async () => {
      await this.disconnect();

      const client = new ImapFlow({
        host: this.config.imap.host,
        port: this.config.imap.port,
        secure: this.config.imap.secure,
        doSTARTTLS: this.config.imap.secure ? undefined : true,
        auth: {
          user: this.config.imap.username,
          pass: this.config.imap.password,
        },
        tls: tlsOptionsFor(this.config.imap.host, this.config.runtime),
        disableAutoIdle: true,
        maxIdleTime: this.config.runtime.idleMaxSeconds * 1000,
        logger: false,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
      });

      client.on("error", (error) => {
        this.log.warn("IMAP client error", "IMAPService", error);
      });
      client.once("close", () => this.closedAt.set(client, Date.now()));

      this._connectingClient = client;
      try {
        // Outside any call's scope: what this connection later triggers is not part of the call that opened it.
        await this.callScope.exit(() => client.connect());
        this.client = client;
      } finally {
        if (this._connectingClient === client) this._connectingClient = undefined;
      }
    })().finally(() => {
      this._connectingPromise = undefined;
    });

    return this._connectingPromise;
  }

  /** Drops a connection that is still being opened (not yet logged in), so it cannot finish after the caller gave up. */
  abortConnecting(): void {
    const client = this._connectingClient;
    this._connectingClient = undefined;
    client?.close();
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    if (!client) {
      return;
    }
    // Forget this client now, not after the logout: a call that connects while the logout is still running
    // installs a new client, and clearing `this.client` afterwards used to forget THAT one, leaving it open
    // and never reused (one leaked Bridge session each time).
    this.client = undefined;

    try {
      if (client.usable) {
        await client.logout();
      } else {
        client.close();
      }
    } catch (error) {
      this.log.warn("IMAP disconnect failed", "IMAPService", error);
      client.close();
    }
  }

  // Drops `client` only while it is still the current connection: one opened since is healthy and in use.
  private async dropClient(client: ImapFlow): Promise<void> {
    if (this.client === client) await this.disconnect().catch(() => {});
  }

  isConnected(): boolean {
    return Boolean(this.client?.usable);
  }

  async ping(): Promise<void> {
    const client = await this.ensureConnected();
    await client.noop();
  }

  // What Bridge announces about itself (its greeting and ID answer), for bug reports. Empty before a connection.
  getServerInfo(): { greeting?: string; version?: string; os?: string; name?: string } {
    const client = this.client as unknown as { greeting?: unknown; serverInfo?: Record<string, unknown> | null } | undefined;
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : undefined);
    return {
      greeting: text(client?.greeting),
      version: text(client?.serverInfo?.version),
      os: text(client?.serverInfo?.os),
      name: text(client?.serverInfo?.name),
    };
  }

  // PROTONMAIL_SHORTEN_LINKS (off by default): long tracking links in the Markdown body become host/…
  private maybeShortenLinks(text: string | undefined): string | undefined {
    return text && this.config.runtime?.shortenLinks ? shortenLongLinks(text) : text;
  }

  // The folders this account keeps in its index (PROTONMAIL_AUTO_SYNC_FOLDER, or the account's own autoSyncFolder).
  getSyncFolderList(): string[] {
    const list = (this.config.runtime?.autoSyncFolder ?? "INBOX,Sent")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    return list.length > 0 ? list : ["INBOX"];
  }

  getIdleStatus(): Record<string, unknown> {
    return {
      enabled: this.config.runtime.idleWatchEnabled,
      connected: this.isConnected(),
      maxSeconds: this.config.runtime.idleMaxSeconds,
      lastIdleAt: this.lastIdleAt,
      lastIdleChangeAt: this.lastIdleChangeAt,
      lastIdleEventCount: this.lastIdleEventCount,
      lastIdleError: this.lastIdleError,
    };
  }

  async waitForMailboxChanges(input: {
    folder?: string;
    timeoutMs?: number;
  } = {}): Promise<{
    folder: string;
    timeoutMs: number;
    checkedAt: string;
    changed: boolean;
    events: Array<Record<string, unknown>>;
  }> {
    const folder = input.folder?.trim() || "INBOX";
    const timeoutMs = normalizeLimit(input.timeoutMs, this.config.runtime.idleMaxSeconds * 1000, 1_000, 300_000);

    // IDLE semaphore: prevent stacking concurrent IDLE sessions per folder,
    // which would exhaust Proton Bridge's connection limit. A caller that arrives while a session is
    // already watching (typically the background watcher, while the wait_for_mailbox_changes tool is
    // called) does not start another one: it waits, up to its own timeout, for the next session to see a
    // change, instead of answering "no changes" at once.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const active = this._idleSession.get(folder);
      if (!active) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        active.catch(() => undefined),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), remaining); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
      if (result?.changed) return { ...result, timeoutMs };
      // The session ended without a change (or its caller failed): give the next one a moment to start,
      // then wait on it, until this caller's own time is up.
      await new Promise<void>((resolve) => { const t = setTimeout(resolve, 20); t.unref?.(); });
    }
    if (this._idleSession.get(folder)) {
      return { folder, timeoutMs, checkedAt: new Date().toISOString(), changed: false, events: [] };
    }

    // The mark must be cleared whatever happens, including a failure to connect: it used to be set before
    // connecting, outside the try/finally, so one failed connect (Bridge down at startup) left the folder
    // "watched" forever and every later call returned "no changes" instantly.
    const session = (async () => {
      const client = await this.ensureConnected();
      return this.waitForMailboxChangesWithClient(client, folder, timeoutMs, true);
    })();
    this._idleSession.set(folder, session);
    try {
      return await session;
    } finally {
      if (this._idleSession.get(folder) === session) this._idleSession.delete(folder);
    }
  }

  private async waitForMailboxChangesWithClient(
    client: ImapFlow,
    folder: string,
    timeoutMs: number,
    allowReconnectRetry: boolean,
  ): Promise<{
    folder: string;
    timeoutMs: number;
    checkedAt: string;
    changed: boolean;
    events: Array<Record<string, unknown>>;
  }> {
    // imapflow.preCheck is an internal hook used here to interrupt IDLE early.
    // If this breaks after an imapflow upgrade, inspect the library's IDLE
    // implementation for the current cancellation/break mechanism.
    const idleClient = client as unknown as {
      maxIdleTime?: number | false;
      preCheck?: false | (() => Promise<void>);
      idling?: boolean;
    };
    const previousMaxIdle = idleClient.maxIdleTime;
    const events: Array<Record<string, unknown>> = [];
    let idleBreakRequested = false;

    const requestIdleBreak = () => {
      if (idleBreakRequested) {
        return;
      }
      idleBreakRequested = true;

      const breaker = idleClient.preCheck;
      if (typeof breaker === "function") {
        breaker().catch((error) => {
          this.log.warn("Failed to break IMAP IDLE probe", "IMAPService", {
            folder,
            error,
          });
        });
      }
    };

    // Operations queued ahead of the watcher run on this connection, in whatever folder they need.
    const watched = normalizeFolderPath(folder);
    const elsewhere = (event: { path?: string }) => event.path !== undefined && normalizeFolderPath(event.path) !== watched;

    const onExists = (event: { path?: string; count?: number; exists?: number }) => {
      if (elsewhere(event)) return;
      const mailbox = client.mailbox || undefined;
      events.push({ type: "exists", count: event.count ?? event.exists ?? mailbox?.exists });
      requestIdleBreak();
    };
    const onExpunge = (event: { path?: string; seq?: number }) => {
      if (elsewhere(event)) return;
      events.push({ type: "expunge", seq: event.seq });
      requestIdleBreak();
    };
    const onFlags = (event: { path?: string; seq?: number; uid?: number }) => {
      if (elsewhere(event)) return;
      events.push({ type: "flags", seq: event.seq, uid: event.uid });
      requestIdleBreak();
    };

    client.on("exists", onExists);
    client.on("expunge", onExpunge);
    client.on("flags", onFlags);

    let lock;
    try {
      lock = await client.getMailboxLock(folder, { readOnly: true });
    } catch (error) {
      // The client is reused: listeners left on it would keep collecting events for a call that is gone.
      client.off("exists", onExists);
      client.off("expunge", onExpunge);
      client.off("flags", onFlags);
      throw error;
    }
    this.lockedClients.add(client);

    // Yield to operations waiting for the lock (see IDLE_YIELD_* above). The graceful
    // break is retried on every poll because preCheck only exists once IDLE has actually
    // started; if the lock is still held IDLE_YIELD_FORCE_MS after the first waiter was
    // seen, `yieldForced` resolves and the race below drops the connection.
    let idleBrokenForOps = false;
    let waiterTicks = 0;
    let resolveYieldForced: (() => void) | undefined;
    const yieldForced = new Promise<"yield-forced">((resolve) => {
      resolveYieldForced = () => resolve("yield-forced");
    });
    const opWatchdog = setInterval(() => {
      const waiting = this._pendingMailboxOps > 0;
      // Also delivers a break asked for before IDLE had started, when there was nothing to call yet.
      const breaker = idleClient.preCheck;
      if ((waiting || idleBreakRequested) && typeof breaker === "function") {
        breaker().catch(() => {});
      }
      if (!waiting) {
        waiterTicks = 0;
        return;
      }
      idleBrokenForOps = true;
      // Counted in ticks, not clock time: after a sleep or a stalled event loop the clock is past the limit
      // before the server's answer to DONE has been read.
      if (++waiterTicks > IDLE_YIELD_FORCE_MS / IDLE_YIELD_POLL_MS) {
        resolveYieldForced?.();
      }
    }, IDLE_YIELD_POLL_MS);
    // Deliberately NOT unref'd: it lives only while this call holds the lock (cleared in
    // the finally below, at the latest when IDLE ends), and an operation may be waiting on
    // it — an unref'd timer lets the process/test runner declare the event loop finished
    // while that operation is still pending.

    let timedOutHard = false;
    let hardTimeoutTimer: NodeJS.Timeout | undefined;
    let resolveHardTimeout: (() => void) | undefined;
    const hardTimeout = new Promise<"hard-timeout">((resolve) => {
      resolveHardTimeout = () => resolve("hard-timeout");
    });

    // Best-effort graceful break — NOT what enforces the timeout (see the
    // Promise.race below for why this alone isn't trustworthy). The grace runs from the moment DONE is
    // asked for: timed from the start of IDLE, a sleep or a stalled event loop left both overdue at once.
    const timeout = setTimeout(() => {
      requestIdleBreak();
      hardTimeoutTimer = setTimeout(() => resolveHardTimeout?.(), HARD_IDLE_TIMEOUT_GRACE_MS);
      hardTimeoutTimer.unref?.();
    }, timeoutMs);
    timeout.unref?.();

    try {
      idleClient.maxIdleTime = timeoutMs;

      // imapflow's client.idle() early-returns as a no-op when `idling` is
      // already true (see imap-flow.js: `async idle() { if (!this.idling) ... }`).
      // Proton Bridge can terminate an IDLE session server-side without our DONE,
      // which leaves imapflow's `idling` stuck true even though the socket is
      // still "usable" — so ensureConnected() won't reconnect, and every
      // subsequent idle() returns instantly. That turns the caller's watch loop
      // into a 100%-CPU busy spin (observed: an orphaned process burning a full
      // core for days). Our IDLE calls are serialized per folder via _idleSession
      // and awaited by the caller, so no legitimate IDLE can be in flight here —
      // if the flag is set, it is stuck. Clear it so idle() actually enters IDLE
      // and blocks.
      if (idleClient.idling) {
        this.log.warn("Clearing stuck IMAP IDLE state before re-entering IDLE", "IMAPService", {
          folder,
        });
        idleClient.idling = false;
      }

      const idleStartedAt = Date.now();

      // imapflow's own maxIdleTime is a keepalive-refresh interval, NOT a
      // caller-facing timeout: internally it breaks and immediately restarts
      // a fresh IDLE every maxIdleTime ms (see imapflow's commands/idle.js
      // runIdleLoop — `if (stillIdling) return runIdleLoop()`), so
      // client.idle() can keep looping indefinitely instead of ever
      // resolving when nothing else happens to break it. Confirmed live:
      // timeoutSeconds:10 hung past 120s. requestIdleBreak() above is a
      // best-effort attempt at imapflow's graceful preCheck/DONE path, but
      // that path is exactly what's proven unreliable — the actual
      // documented "always has a hard timeout" contract must not depend on
      // it, so it's enforced here independently via Promise.race.
      const idlePromise = client.idle().then(() => "idle-resolved" as const);
      // Attach a catch immediately: if this loses the race, the connection
      // gets force-disconnected below and this promise may later reject on
      // the now-closed socket — that must not become an unhandled rejection.
      idlePromise.catch(() => {});
      const outcome = await Promise.race([idlePromise, hardTimeout, yieldForced]);

      if (outcome === "hard-timeout" || outcome === "yield-forced") {
        timedOutHard = true;
        // Read before disconnect() changes them. elapsedMs far above timeoutMs means the timers fired late
        // (a sleeping machine); close to timeoutMs means the break itself did not end the IDLE.
        this.log.warn("IMAP IDLE exceeded its hard timeout; disconnecting to clear stuck state", "IMAPService", {
          folder,
          timeoutMs,
          outcome,
          elapsedMs: Date.now() - idleStartedAt,
          breakRequested: idleBreakRequested,
          idling: Boolean(idleClient.idling),
          breakerPresent: typeof idleClient.preCheck === "function",
          waitingOperations: this._pendingMailboxOps,
        });
        // Force-disconnect rather than trying to gracefully unwind — a dropped
        // connection is unambiguous where imapflow's own break mechanism just
        // proved it wasn't. This is also what prevents the stuck-IDLE busy-spin
        // described above from surviving into the caller's next attempt.
        await this.dropClient(client);
        this.consecutiveFastIdleReturns = 0;
        const checkedAt = new Date().toISOString();
        const changed = events.length > 0;
        this.lastIdleAt = checkedAt;
        this.lastIdleError = undefined;
        if (changed) {
          this.lastIdleChangeAt = checkedAt;
          this.lastIdleEventCount = events.length;
        }
        return { folder, timeoutMs, checkedAt, changed, events };
      }

      const idleElapsedMs = Date.now() - idleStartedAt;
      const checkedAt = new Date().toISOString();
      const changed = events.length > 0;

      if (changed || idleElapsedMs >= MIN_HEALTHY_IDLE_MS || idleBrokenForOps) {
        // A real mailbox change, or a full-duration idle that simply timed out
        // with nothing to report — both are healthy outcomes.
        this.consecutiveFastIdleReturns = 0;
      } else {
        // See MAX_CONSECUTIVE_FAST_IDLE_RETURNS above: a lone fast/event-less
        // return is expected connection sharing, not evidence of a stuck idle.
        this.consecutiveFastIdleReturns += 1;
        if (this.consecutiveFastIdleReturns >= MAX_CONSECUTIVE_FAST_IDLE_RETURNS) {
          this.log.warn(
            "IMAP IDLE returned without blocking several times in a row; resetting connection",
            "IMAPService",
            { folder, idleElapsedMs, consecutiveFastIdleReturns: this.consecutiveFastIdleReturns },
          );
          await this.dropClient(client);
          this.consecutiveFastIdleReturns = 0;
        }
      }
      this.lastIdleAt = checkedAt;
      this.lastIdleError = undefined;
      if (changed) {
        this.lastIdleChangeAt = checkedAt;
        this.lastIdleEventCount = events.length;
      }
      return {
        folder,
        timeoutMs,
        checkedAt,
        changed,
        events,
      };
    } catch (error) {
      this.lastIdleError = error instanceof Error ? error.message : String(error);
      if (allowReconnectRetry && !isLikelyAuthenticationError(error)) {
        await this.dropClient(client);
        const freshClient = await this.ensureConnected();
        return this.waitForMailboxChangesWithClient(freshClient, folder, timeoutMs, false);
      }
      throw error;
    } finally {
      clearInterval(opWatchdog);
      clearTimeout(timeout);
      clearTimeout(hardTimeoutTimer);
      client.off("exists", onExists);
      client.off("expunge", onExpunge);
      client.off("flags", onFlags);
      this.lockedClients.delete(client);
      if (!timedOutHard) {
        // On the hard-timeout path the client was already force-disconnected
        // above — its lock and maxIdleTime belong to a now-closed socket, and
        // this.client is already undefined so the next call reconnects fresh.
        lock.release();
        idleClient.maxIdleTime = previousMaxIdle;
      }
    }
  }

  async getFolders(forceRefresh = false): Promise<FolderInfo[]> {
    // See FOLDER_CACHE_TTL_MS above — treat the cache as stale once it's old
    // enough that an external change plausibly happened, even if nothing in
    // this process asked for forceRefresh.
    const isStale = !this.folderCacheAt || Date.now() - this.folderCacheAt > FOLDER_CACHE_TTL_MS;
    if (this.folderCache && !forceRefresh && !isStale) {
      return this.folderCache;
    }

    let client = await this.ensureConnected();
    let folders;
    try {
      folders = await client.list({
        statusQuery: { messages: true, unseen: true, uidNext: true },
      });
    } catch (error) {
      // ensureConnected()'s `this.client?.usable` check is a snapshot — it can
      // pass a beat before a concurrent disconnect (e.g. the IDLE watcher
      // resetting a stuck connection) actually tears the socket down, handing
      // this call a client that dies mid-request. Reproduced live: sync_folders
      // failed with NoConnection 2ms after an unrelated "IMAP IDLE returned
      // without blocking; resetting connection" log line. A plain read has no
      // side effect to double up on, so just reconnect and retry once.
      if ((error as { code?: string } | undefined)?.code !== "NoConnection") {
        throw error;
      }
      await this.dropClient(client);
      client = await this.ensureConnected();
      folders = await client.list({
        statusQuery: { messages: true, unseen: true, uidNext: true },
      });
    }

    const reportedRoles = new Set(folders.map((entry) => reportedRole(entry) ?? ""));
    this.folderCache = folders.map((entry) => mapFolder(entry, reportedRoles));
    this.folderCacheAt = Date.now();
    this.folderStructureCache = this.folderCache;
    this.folderStructureAt = this.folderCacheAt;
    return this.folderCache;
  }

  // For callers that only need WHERE folders are (path, flags, special-use), not how many
  // messages they hold. getFolders() re-lists every folder with a STATUS each — measured
  // on a real Bridge (57 folders) at ~0.9 s — and every message mutation (append, delete,
  // move, flag…) invalidates it because the counts changed. Resolving "which folder is
  // Drafts" right after appending a draft therefore paid that ~0.9 s again on every edit
  // of a synced draft and on the first search after any change. The structure only
  // changes when a folder is created, renamed or deleted (or the cache is cleared, or the
  // TTL runs out), so it is kept across count invalidations.
  private async getFolderStructure(): Promise<FolderInfo[]> {
    if (
      this.folderStructureCache &&
      this.folderStructureAt !== undefined &&
      Date.now() - this.folderStructureAt <= FOLDER_CACHE_TTL_MS
    ) {
      return this.folderStructureCache;
    }
    return this.getFolders();
  }

  async syncFolders(): Promise<{ syncedAt: string; folders: FolderInfo[] }> {
    const folders = await this.getFolders(true);
    const syncedAt = new Date().toISOString();
    return { syncedAt, folders };
  }

  // Two distinct failure modes land here and both are resolved the same way —
  // by checking what the folder list actually says instead of trusting the
  // thrown error:
  //   1. NoConnection: a write sent right as imapflow cycles its socket (IDLE
  //      renewal, or Bridge dropping the connection under it) can throw
  //      "Connection not available" even though the command already reached
  //      the server. Reproduced live: create/rename/delete all left the
  //      mailbox in the post-command state while still throwing NoConnection.
  //   2. A genuine IMAP NO/BAD ("Command failed") for a mutation whose goal
  //      state turns out to already hold — e.g. delete_label on a label a
  //      prior call already removed. Bridge often returns this with no
  //      `.responseText` at all, so there's no reason string to show the
  //      caller; reported live as delete_label on an already-gone label
  //      failing with a bare "Command failed" and nothing else to go on.
  // Blindly retrying the same mutation after either would risk failing a
  // *second* time for the opposite reason ("already exists" / "no such
  // mailbox"), reporting an error for a request that in fact succeeded.
  // Reconnect (only needed for case 1) and check the actual folder list
  // first; only re-send the mutation if the goal demonstrably wasn't met —
  // and even then, only retry when reconnecting is what plausibly caused the
  // first attempt to fail, not for an unrelated server rejection.
  private async mutateFolderWithReconnectCheck<T>(
    mutate: () => Promise<T>,
    alreadyApplied: (folders: FolderInfo[]) => T | undefined,
  ): Promise<T> {
    try {
      return await mutate();
    } catch (error) {
      const isNoConnection = (error as { code?: string } | undefined)?.code === "NoConnection";
      if (isNoConnection) {
        await this.disconnect().catch(() => {});
      }
      const folders = await this.getFolders(true);
      const applied = alreadyApplied(folders);
      if (applied !== undefined) {
        return applied;
      }
      if (!isNoConnection) {
        // describeImapError surfaces imapflow's non-standard `.responseText`
        // (Bridge's actual rejection reason) alongside the generic "Command
        // failed" message — written for exactly this rethrow but never
        // wired in, so every genuine label/folder failure (e.g. the repeated
        // delete_label failures on Labels/gmail-import-temp seen live in the
        // audit log) surfaced with no explanation at all.
        const described = describeImapError(error);
        throw described && error instanceof Error && described !== error.message
          ? new Error(described)
          : error;
      }
      return mutate();
    }
  }

  async createFolder(path: string): Promise<{
    path: string;
    created: boolean;
    folder?: FolderInfo;
  }> {
    const trimmed = path?.trim();
    if (!trimmed) {
      throw new Error("Folder path is required.");
    }

    // The server creates a missing parent along with the folder. If the folder itself is then refused (a name that
    // is too long, say) the parent would be left behind, so the parents this call is about to create are noted.
    const known = new Set((await this.getFolders().catch(() => [])).map((entry) => entry.path));
    const parents = known.size === 0 ? [] : missingParents(trimmed, known);

    let response: { path: string; created?: boolean };
    try {
      response = await this.mutateFolderWithReconnectCheck(
        async () => {
          const client = await this.ensureConnected();
          return client.mailboxCreate(trimmed);
        },
        (folders) => {
          const existing = folders.find((entry) => entry.path === trimmed);
          return existing ? { path: existing.path, created: true } : undefined;
        },
      );
    } catch (error) {
      await this.removeCreatedParents(parents);
      throw error;
    }

    this.folderCache = undefined;
    this.folderStructureCache = undefined;
    const folders = await this.getFolders(true);
    const folder = folders.find((entry) => entry.path === response.path);

    return { path: response.path, created: response.created !== false, folder };
  }

  // Removes parents a failed createFolder left behind, deepest first. They were absent before the call, so they are
  // empty; whatever cannot be removed is left alone.
  private async removeCreatedParents(parents: string[]): Promise<void> {
    if (parents.length === 0) return;
    this.folderCache = undefined;
    this.folderStructureCache = undefined;
    const now = new Set((await this.getFolders(true).catch(() => [])).map((entry) => entry.path));
    for (const parent of [...parents].reverse()) {
      if (!now.has(parent)) continue;
      try {
        await this.deleteFolder(parent);
      } catch {
        // Not removable (or already gone): nothing more to do for a leftover empty folder.
      }
    }
  }

  async renameFolder(path: string, newPath: string): Promise<{
    path: string;
    newPath: string;
    folder?: FolderInfo;
    warning?: string;
  }> {
    const fromPath = path?.trim();
    const toPath = newPath?.trim();
    if (!fromPath) {
      throw new Error("Source folder path is required.");
    }
    if (!toPath) {
      throw new Error("Target folder path is required.");
    }
    if (fromPath === toPath) {
      throw new Error("Source and target paths are identical.");
    }
    await this.refuseSystemFolder(fromPath, "rename");
    await this.refuseSystemTarget(toPath);

    const response = await this.mutateFolderWithReconnectCheck(
      async () => {
        const client = await this.ensureConnected();
        return client.mailboxRename(fromPath, toPath);
      },
      (folders) => {
        const renamed = folders.some((entry) => entry.path === toPath);
        return renamed ? { path: fromPath, newPath: toPath } : undefined;
      },
    );

    this.folderCache = undefined;
    this.folderStructureCache = undefined;
    for (const [id, cached] of this.messageCache) {
      if (cached.folder === response.path) {
        this.messageCache.delete(id);
      }
    }
    const folders = await this.getFolders(true);
    const folder = folders.find((entry) => entry.path === response.newPath);

    // The IMAP RENAME response only means the server accepted the command —
    // it's not proof the source path is actually gone. Found via a live
    // report: renaming a Gmail-import label left BOTH the old and new
    // labels behind (Bridge/Proton apparently implemented it as create-new
    // + leave-old-orphaned for that label, not an atomic rename), and this
    // method had no way to detect or surface that — it just reported a
    // clean rename. Check for the source path still existing and warn
    // instead of silently claiming success.
    const stillExists = folders.some((entry) => entry.path === response.path);
    const warning = stillExists
      ? `Rename reported success, but "${response.path}" still exists alongside "${response.newPath}" — this looks like a duplicate, not a clean rename. Verify both and delete the stale one manually if so.`
      : undefined;

    return { path: response.path, newPath: response.newPath, folder, warning };
  }

  // System folders, by name (any capitalisation, with or without surrounding slashes) and by the special-use
  // the server itself reports. Compared on the normalised name: "inbox", "INBOX/" and "/Trash" are the same
  // folders as "INBOX" and "Trash".
  private async refuseSystemFolder(path: string, verb: "delete" | "rename"): Promise<void> {
    const normalized = trimSlashes(path).trim().toLowerCase();
    if (RESERVED_FOLDER_NAMES.has(normalized)) {
      throw new Error(`Refusing to ${verb} reserved system folder ${path}.`);
    }
    const known = await this.getFolders().catch(() => [] as Array<{ path: string; specialUse?: string }>);
    const target = known.find((entry) => trimSlashes(entry.path).toLowerCase() === normalized);
    if (target?.specialUse) {
      throw new Error(`Refusing to ${verb} system folder ${path} (it is the server's ${target.specialUse} folder).`);
    }
  }

  // A rename must not put a folder, and the mail in it, under Trash, Spam or another system folder.
  private async refuseSystemTarget(path: string): Promise<void> {
    await this.refuseSystemFolder(path, "rename");
    const parts = trimSlashes(path).trim().toLowerCase().split("/");
    const known = await this.getFolders().catch(() => [] as Array<{ path: string; specialUse?: string }>);
    const system = new Set(known.filter((entry) => entry.specialUse).map((entry) => trimSlashes(entry.path).toLowerCase()));
    for (let depth = 1; depth < parts.length; depth += 1) {
      const parent = parts.slice(0, depth).join("/").trim();
      if ((depth === 1 && parent !== "folders" && parent !== "labels" && RESERVED_FOLDER_NAMES.has(parent)) || system.has(parent)) {
        throw new Error(`Refusing to rename to ${path}: it is under a system folder.`);
      }
    }
  }

  async deleteFolder(path: string): Promise<{
    path: string;
    deleted: true;
  }> {
    const trimmed = path?.trim();
    if (!trimmed) {
      throw new Error("Folder path is required.");
    }

    await this.refuseSystemFolder(trimmed, "delete");

    const response = await this.mutateFolderWithReconnectCheck<{ path: string }>(
      async () => {
        const client = await this.ensureConnected();
        return client.mailboxDelete(trimmed);
      },
      (folders) => {
        const stillExists = folders.some((entry) => entry.path === trimmed);
        return stillExists ? undefined : { path: trimmed };
      },
    );

    this.folderCache = undefined;
    this.folderStructureCache = undefined;
    for (const [id, cached] of this.messageCache) {
      if (cached.folder === response.path) {
        this.messageCache.delete(id);
      }
    }
    await this.getFolders(true);

    return { path: response.path, deleted: true };
  }

  async getEmails(input: GetEmailsInput = {}): Promise<{
    folder: string;
    total: number;
    limit: number;
    offset: number;
    emails: EmailSummary[];
  }> {
    const folder = input.folder?.trim() || "INBOX";
    // normalizeLimit's own default max (250) silently truncated any caller that
    // legitimately needs a deeper fetch — notably index.ts's multi-account get_emails
    // merge, which fetches offset 0 up to (requestedOffset + limit) from every
    // account so each account's true contribution to the global page is captured.
    // With offset already allowed up to 10_000, capping limit at 250 meant that
    // overfetch got silently clamped right back down, so a page past position 250
    // (e.g. offset:250,limit:25 on a 300-message mailbox) came back empty even
    // though the messages exist — the fetch never actually reached them.
    //
    // Found live again (external review, second pass): raising this to 10_000
    // just moved the same boundary further out instead of removing it —
    // offset:10_000,limit:25 (both individually in-bounds: offset's own max is
    // 10_000, and get_emails' outer page-size is separately capped at 250 in
    // index.ts) needs an internal fetch depth of 10_025, which this cap of
    // 10_000 still truncated, so that page came back empty too. Raised to
    // 10_250 — offset's max (10_000) plus the largest possible outer limit
    // (250) — so any offset+limit combination that's individually within
    // documented bounds is never silently truncated below what it asked for.
    // This still isn't free (a very deep page pulls that many headers per
    // account), but it fixes the correctness bug; the cost is a separate,
    // larger question the review flagged too (worth cursors eventually, not a
    // single-number fix).
    //
    // Found live again (external review, third pass): get_emails' hasMore now
    // fetches one extra item beyond offset+limit to directly detect a next page
    // under any filter (see its own comment for why neither of the two
    // approaches tried before that worked for both the lopsided-accounts case
    // AND a restrictive beforeUid filter) — so the deepest possible request is
    // offset's max (10_000) + outer limit's max (250) + 1, one past the cap
    // above. Bumped by that same 1.
    const limit = normalizeLimit(input.limit, 50, 1, 10_251);
    const offset = normalizeLimit(input.offset, 0, 0, 1_000_000);

    return this.withMailbox(folder, true, async (client) => {
      // biome-ignore lint/complexity/useOptionalChain: ImapFlow returns `false`, not undefined; `?.` does not type-check on it
      const total = client.mailbox && client.mailbox.exists ? client.mailbox.exists : 0;
      if (total === 0 || offset >= total) {
        return { folder, total, limit, offset, emails: [] };
      }

      const uidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
      const emails: EmailSummary[] = [];
      const fetchQuery = input.includeSnippet ? FETCH_DETAIL_QUERY : FETCH_SUMMARY_QUERY;

      if (input.beforeUid !== undefined) {
        // Nothing lies below UID 1. Asking for "1:0" would not mean "empty": IMAP ranges are unordered, so it
        // is "0:1" and returns UID 1 again, which would keep a cursor loop at the oldest message going forever.
        if (!(input.beforeUid > 1)) {
          return { folder, total, limit, offset, emails: [] };
        }
        // UID-based pagination: search for UIDs below the given upper bound
        const searchQuery: SearchObject = { uid: `1:${input.beforeUid - 1}` };
        const uids = await client.search(searchQuery, { uid: true });
        if (!uids || uids.length === 0) {
          return { folder, total, limit, offset, emails: [] };
        }
        // Use the UID-filtered count as effectiveTotal for accurate early-exit
        // (total reflects mailbox.exists which includes UIDs >= beforeUid)
        const effectiveTotal = uids.length;
        if (offset >= effectiveTotal) {
          return { folder, total, limit, offset, emails: [] };
        }
        const sorted = input.sortByUid === "asc" ? uids.sort((a, b) => a - b) : uids.sort((a, b) => b - a);
        const page = sorted.slice(offset, offset + limit);
        if (page.length === 0) {
          return { folder, total, limit, offset, emails: [] };
        }
        const uidSet = page.join(",");
        for await (const message of client.fetch(uidSet, fetchQuery, { uid: true })) {
          const summary = this.toSummary(folder, message, uidValidity);
          const enriched =
            input.includeSnippet && message.source ? await this.withParsedSource(summary, message.source) : summary;
          emails.push(enriched);
          this.messageCache.set(enriched.id, enriched);
          this.capMessageCache();
        }
      } else {
        // Found on review: sortByUid only sorted the fetched page afterward
        // (below) — the *range itself* was always anchored to the newest
        // end regardless of direction, so "asc" (oldest first) paginated
        // through progressively OLDER newest-end windows (91-100, then
        // 81-90) instead of walking forward from the true oldest message
        // (1-10, then 11-20), contradicting the documented "oldest first"
        // behavior and never reaching a stable, monotonically-advancing
        // cursor across pages.
        let startSeq: number;
        let endSeq: number;
        if (input.sortByUid === "asc") {
          startSeq = offset + 1;
          endSeq = Math.min(total, startSeq + limit - 1);
        } else {
          endSeq = total - offset;
          startSeq = Math.max(1, endSeq - limit + 1);
        }

        for await (const message of client.fetch(`${startSeq}:${endSeq}`, fetchQuery)) {
          const summary = this.toSummary(folder, message, uidValidity);
          const enriched =
            input.includeSnippet && message.source ? await this.withParsedSource(summary, message.source) : summary;
          emails.push(enriched);
          this.messageCache.set(enriched.id, enriched);
          this.capMessageCache();
        }
      }

      // The page window is chosen by sequence number/UID in both directions, so the page
      // must be ordered by UID too. Sorting "desc" by Date header scrambled pages (and
      // beforeUid cursors) in folders whose dates don't track UID order, e.g. imports or Trash.
      const sorted =
        input.sortByUid === "asc"
          ? emails.sort((a, b) => a.uid - b.uid)
          : emails.sort((a, b) => b.uid - a.uid);

      return {
        folder,
        total,
        limit,
        offset,
        emails: sorted,
      };
    });
  }

  async getEmailById(emailId: string, checkLabel?: string): Promise<EmailDetail> {
    const { detail } = await this.getParsedMailDetail(emailId, checkLabel);
    return detail;
  }

  async searchEmails(input: SearchEmailsInput = {}): Promise<{
    folders: string[];
    limit: number;
    total: number;
    totalMatched: number;
    hasMore: boolean;
    emails: EmailSummary[];
  }> {
    const limit = normalizeLimit(input.limit, 50);
    // A label that names real folder(s) (Proton: "Newsletters" = Labels/Newsletters) is
    // answered by searching just those folders — every message in them has the label.
    const labelFolders = await this.resolveLabelFolders(input);
    const folders = labelFolders ?? (await this.resolveSearchFolders(input));
    // Bridge cannot match non-ASCII values: send a narrowed ASCII query and verify locally.
    const { imapInput, criteria: nonAsciiCriteria } = splitNonAsciiCriteria(input);
    const searchQuery = this.buildSearchQuery(imapInput);
    const collected: EmailSummary[] = [];
    let totalMatched = 0;
    let anyCandidatesUnexamined = false;

    // Local-only filters (hasAttachment/attachmentName/label/threadId/senderDomain/
    // mailboxRole) are everything matchesLocalSearchFilters checks — IMAP SEARCH
    // (buildSearchQuery above) can't express any of them server-side, so they can
    // only be evaluated after a candidate's full data is fetched.
    const hasLocalOnlyFilters =
      nonAsciiCriteria !== undefined ||
      typeof input.hasAttachment === "boolean" ||
      Boolean(input.threadId) ||
      // Already guaranteed by the folder scope when it resolved to the label's folder(s);
      // treating it as a local-only filter would fetch the date of every message in the
      // folder (50k for a big label) just to re-check what the folder already says.
      (Boolean(input.label) && labelFolders === undefined) ||
      Boolean(input.attachmentName) ||
      Boolean(input.senderDomain) ||
      Boolean(input.mailboxRole);

    for (const folder of folders) {
      const { results: emails, moreRemain } = await this.withMailbox(folder, true, async (client) => {
        const uids = await this.searchUids(client, searchQuery, imapInput);
        totalMatched += uids.length;
        if (uids.length === 0) {
          return { results: [], moreRemain: false };
        }

        // A non-ASCII free-text query is verified against the body, so it needs the source too.
        const needsBody = Boolean(nonAsciiCriteria?.query);
        const fetchQuery = input.includeSnippet || needsBody ? FETCH_DETAIL_QUERY : FETCH_SUMMARY_QUERY;
        const uidValidity = (client.mailbox || undefined)?.uidValidity?.toString();

        if (!hasLocalOnlyFilters) {
          // UID order does not track date order (e.g. after a cross-provider import),
          // so a naive slice(-limit) on UIDs can silently drop the newest messages.
          // Fetch cheap INTERNALDATE-only headers first, sort by date, then pick the target UIDs.
          let targetUids = uids;
          if (uids.length > limit) {
            const dated: { uid: number; date: number }[] = [];
            for await (const message of client.fetch(uids, FETCH_INDEX_QUERY, { uid: true })) {
              dated.push({ uid: message.uid, date: new Date(message.internalDate ?? 0).getTime() });
            }
            targetUids = pickNewestUids(dated, limit);
          } else {
            targetUids = [...uids].reverse();
          }

          const results: EmailSummary[] = [];
          for await (const message of client.fetch(targetUids, fetchQuery, { uid: true })) {
            const summary = this.toSummary(folder, message, uidValidity);
            const enriched =
              input.includeSnippet && message.source ? await this.withParsedSource(summary, message.source) : summary;
            results.push(enriched);
            this.messageCache.set(enriched.id, enriched);
            this.capMessageCache();
          }
          return { results, moreRemain: false };
        }

        // A local-only filter narrows the FINAL result, not the IMAP-SEARCH candidate
        // set — applying it after picking the newest `limit` UIDs (as the branch above
        // does) can silently drop a genuine match that isn't among the newest `limit`
        // candidates by date, because it never even gets fetched. E.g.: an older
        // message with a real attachment, behind a newer attachment-less one, and
        // limit:1 — the old newest-N selection would pick only the newer non-match and
        // return nothing, even though a true match exists.
        //
        // Fix: order every candidate newest-first by INTERNALDATE (same cheap header
        // fetch as above), then walk it in bounded batches — fetch a batch, apply the
        // FULL filter (matchesLocalSearchFilters included) to it, keep genuine matches,
        // and continue to the next batch only if `limit` genuine matches haven't been
        // found yet. This mirrors the bounded-batch/resume-cursor reasoning used for
        // large incremental-sync gaps: bound the work done per call instead of fetching
        // the entire broad candidate set regardless of `limit`.
        //
        // The batch SIZE is deliberately not just `limit` — a caller asking for a small
        // number of RESULTS (e.g. limit:1) shouldn't force pathologically small network
        // batches when nothing matches (worst case: one `fetch` call per candidate).
        // SEARCH_FILTER_BATCH_SIZE is a floor under `limit` for the actual batch size;
        // the early-stop-once-`limit`-matches-are-found behavior above is unaffected.
        const batchSize = Math.max(limit, SEARCH_FILTER_BATCH_SIZE);

        // FETCH_INDEX_QUERY's response already includes BODYSTRUCTURE, which is enough
        // to resolve hasAttachment (see extractAttachments/toSummary) without fetching
        // full detail again — so when hasAttachment is the filter, resolve it here and
        // drop the candidates that already fail it, before they ever reach the detail
        // fetch loop below.
        const needsAttachmentPrefilter = typeof input.hasAttachment === "boolean";
        const dated: { uid: number; date: number }[] = [];
        const hasAttachmentByUid = needsAttachmentPrefilter ? new Map<number, boolean>() : undefined;
        for await (const message of client.fetch(uids, FETCH_INDEX_QUERY, { uid: true })) {
          dated.push({ uid: message.uid, date: new Date(message.internalDate ?? 0).getTime() });
          if (hasAttachmentByUid) {
            hasAttachmentByUid.set(message.uid, extractAttachments(message.bodyStructure).length > 0);
          }
        }
        let orderedUids = pickNewestUids(dated, dated.length);
        // The narrowed query can be broad (a short ASCII run, or none at all); bound the work to the
        // newest candidates rather than reading a whole folder. Reported as hasMore, not as exhaustive.
        let nonAsciiScanTruncated = false;
        if (nonAsciiCriteria && orderedUids.length > NON_ASCII_SCAN_CAP) {
          orderedUids = orderedUids.slice(0, NON_ASCII_SCAN_CAP);
          nonAsciiScanTruncated = true;
        }
        if (hasAttachmentByUid) {
          orderedUids = orderedUids.filter(
            (uid) => hasAttachmentByUid.get(uid) === input.hasAttachment,
          );
        }

        const results: EmailSummary[] = [];
        let moreRemain = false;
        for (let offset = 0; offset < orderedUids.length; offset += batchSize) {
          const batch = orderedUids.slice(offset, offset + batchSize);
          for await (const message of client.fetch(batch, fetchQuery, { uid: true })) {
            const summary = this.toSummary(folder, message, uidValidity);
            const parsed = (input.includeSnippet || needsBody) && message.source ? await this.parseOrSkip(message.source, summary.id) : undefined;
            const enriched = input.includeSnippet && parsed ? await this.enrichSummaryFromParsed(summary, parsed, false) : summary;
            this.messageCache.set(enriched.id, enriched);
            this.capMessageCache();
            if (
              matchesLocalSearchFilters(enriched, input) &&
              (!nonAsciiCriteria || matchesNonAsciiCriteria(enriched, nonAsciiCriteria, parsed?.text))
            ) {
              results.push(enriched);
            }
          }
          if (results.length >= limit) {
            moreRemain = offset + batchSize < orderedUids.length || nonAsciiScanTruncated;
            break;
          }
        }
        return { results, moreRemain: moreRemain || nonAsciiScanTruncated };
      });

      collected.push(...emails);
      anyCandidatesUnexamined = anyCandidatesUnexamined || moreRemain;
    }

    const deduped = dedupeEmails(collected);
    const sorted = sortEmailsByNewest(deduped).slice(0, limit);

    // totalMatched/hasMore mean different things depending on whether a local-only
    // filter is present:
    // - No local-only filters: every IMAP-SEARCH candidate is a genuine match (IMAP
    //   already applied every requested filter), so the raw SEARCH count (totalMatched)
    //   is exact, and totalMatched > sorted.length is an exact "more exist" signal.
    // - A local-only filter is present: the raw SEARCH count is pre-filter and can be
    //   wildly misleading here — e.g. this method's own repro (hasAttachment:true over
    //   2 candidates where only 1 genuinely matches) would otherwise report
    //   totalMatched:2 and hasMore:true for a query with nothing further to find.
    //   Report the exact number of genuine matches found among the candidates actually
    //   examined instead (not the full universe — an exact post-filter total would
    //   require scanning every candidate in every folder regardless of `limit`, which
    //   defeats the bounded-batch fix above), and derive hasMore from whether any
    //   folder's bounded scan stopped early with candidates still unexamined, or the
    //   combined cross-folder result was itself truncated to `limit`.
    // Copies dropped by dedupeEmails were counted by the raw SEARCH but are not in the results.
    const totalMatchedForResponse = hasLocalOnlyFilters ? deduped.length : totalMatched - (collected.length - deduped.length);
    const hasMore = hasLocalOnlyFilters
      ? anyCandidatesUnexamined || deduped.length > sorted.length
      : totalMatchedForResponse > sorted.length;

    return {
      folders,
      limit,
      total: sorted.length,
      totalMatched: totalMatchedForResponse,
      hasMore,
      emails: sorted,
    };
  }

  async listAttachments(emailId: string): Promise<{
    emailId: string;
    attachments: EmailDetail["attachments"];
  }> {
    const detail = await this.getEmailById(emailId);
    return {
      emailId,
      attachments: detail.attachments,
    };
  }

  async saveAttachments(input: {
    emailId: string;
    outputPath?: string;
    includeInline?: boolean;
    filenameContains?: string;
    contentType?: string;
    /** Save flat into the folder as <yyyy-mm-dd>_<sender>_<file name>, never replacing a file (used for a whole thread). `defaultName` is the folder under the default directory when no outputPath is given. */
    datedNames?: { defaultName: string };
  }): Promise<{
    emailId: string;
    saved: AttachmentContentResult[];
    failed: Array<{ id?: string; filename?: string; error: string }>;
    skipped: number;
  }> {
    const { detail, parsed } = await this.getParsedMailDetail(input.emailId);
    const attachments = this.mapParsedAttachmentsWithContent(parsed);
    const saved: AttachmentContentResult[] = [];
    const failed: Array<{ id?: string; filename?: string; error: string }> = [];
    let firstError: unknown;
    let skipped = 0;
    // Every file goes into the folder under a name that is free there (see writeFileUnique), so neither two
    // attachments of one name nor a file already there is ever replaced.
    const folder = input.outputPath ? `${resolve(this.resolveOutputPath(input.outputPath))}${pathSeparatorOfSystem}` : undefined;

    for (const attachment of attachments) {
      if (!input.includeInline && attachment.isInline) {
        skipped += 1;
        continue;
      }
      if (
        input.filenameContains &&
        !(attachment.filename || "").toLowerCase().includes(input.filenameContains.toLowerCase())
      ) {
        skipped += 1;
        continue;
      }
      if (
        input.contentType &&
        mimeHeaderString(attachment.contentType).toLowerCase() !== input.contentType.toLowerCase()
      ) {
        skipped += 1;
        continue;
      }

      const attachmentId = attachment.id || attachment.filename || attachment.checksum;
      if (!attachmentId) {
        skipped += 1;
        continue;
      }

      if (input.datedNames) {
        const name = datedAttachmentName(detail.date ?? detail.internalDate, detail.from?.[0]?.address, sanitizeFileName(attachment.filename, attachmentId));
        try {
          saved.push(await this.writeAttachmentDated(input.emailId, attachment, { outputPath: input.outputPath, defaultName: input.datedNames.defaultName }, name));
        } catch (error) {
          firstError ??= error;
          failed.push({ id: attachment.id, filename: attachment.filename, error: error instanceof Error ? error.message : String(error) });
        }
        continue;
      }

      // One attachment that cannot be written must not lose the ones already saved or still to come.
      try {
        saved.push(await this.writeAttachmentToPath(input.emailId, attachment, folder));
      } catch (error) {
        firstError ??= error;
        failed.push({ id: attachment.id, filename: attachment.filename, error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Nothing could be saved at all: that is a failure of the call, not an empty success. The first error is
    // raised as it was (an account mismatch, a missing download directory...) so its meaning is kept.
    if (saved.length === 0 && failed.length > 0) {
      throw firstError;
    }

    return {
      emailId: input.emailId,
      saved,
      failed,
      skipped,
    };
  }

  private extractAttachmentText(attachment: { content: Buffer; contentType?: string; charset?: string }): string | undefined {
    // GAP-12: guard zero-byte attachments before calling toString()
    if (!attachment.content || attachment.content.length === 0 || attachment.content.length > MAX_ATTACHMENT_TEXT_BYTES) {
      return undefined;
    }
    const contentType = mimeHeaderString(attachment.contentType).toLowerCase() || undefined;
    if (contentType === "text/html" || contentType === "text/calendar" || isTextLikeMimeType(attachment.contentType)) {
      const text = decodeAttachmentText(attachment.content, attachment.charset);
      if (text === undefined) return undefined;
      if (contentType === "text/html") return stripHtmlToText(text);
      if (contentType === "text/calendar") return summarizeCalendarText(text);
      return text;
    }
    return undefined;
  }

  // Fetches full attachment content for internal re-attachment (forwarding to
  // SMTP) — deliberately NOT gated by assertAttachmentWithinInlineLimit below,
  // which bounds base64 returned inline in an MCP *tool response*, a much
  // smaller concern than what SMTP can actually send. Reusing
  // getAttachmentContent here would make forwarding an email with anything
  // bigger than maxInlineBytes throw "too large for inline delivery" instead
  // of just forwarding it.
  async getMailForForward(emailId: string): Promise<{ detail: EmailDetail; attachments: EmailAttachmentInput[] }> {
    const { detail, parsed } = await this.getParsedMailDetail(emailId);
    // These are already parsed MIME parts. The file-count limit applies to paths opened from disk.
    const parts = this.mapParsedAttachmentsWithContent(parsed);
    assertAttachmentBudget(parts.map((part) => ({ name: part.filename ?? "attachment", bytes: part.content.length })), attachmentLimit(this.config));
    const attachments = parts.map((part) => ({
      filename: part.filename ?? "attachment",
      content: part.content.toString("base64"),
      contentType: part.contentType,
      cid: part.cid,
      contentDisposition: part.disposition,
    }));
    return { detail, attachments };
  }

  async getAttachmentForForward(emailId: string, attachmentId: string): Promise<{
    filename: string;
    content: string;
    contentType?: string;
    cid?: string;
    contentDisposition?: string;
  }> {
    const attachment = await this.getParsedAttachment(emailId, attachmentId);
    return {
      filename: attachment.filename ?? "attachment",
      content: attachment.content.toString("base64"),
      contentType: attachment.contentType,
      cid: attachment.cid,
      contentDisposition: attachment.disposition,
    };
  }

  async getAttachmentContent(
    emailId: string,
    attachmentId: string,
    options: boolean | { includeBase64?: boolean; forSave?: boolean } = false,
  ): Promise<AttachmentContentResult> {
    const { includeBase64 = false, forSave = false } = typeof options === "boolean" ? { includeBase64: options } : options;
    // The inline-size limit bounds what is put into the reply. A save writes to disk and puts nothing into it.
    if (!forSave) {
      await this.assertAttachmentWithinInlineLimit(emailId, attachmentId);
    }
    const attachment = await this.getParsedAttachment(emailId, attachmentId);
    const base64 = attachment.content.toString("base64");

    return {
      emailId,
      attachment: {
        id: attachment.id,
        filename: attachment.filename,
        contentType: attachment.contentType,
        size: attachment.size,
        disposition: attachment.disposition,
        cid: attachment.cid,
        checksum: attachment.checksum,
        isInline: attachment.isInline,
        kind: attachment.kind,
        isCalendarInvite: attachment.isCalendarInvite,
        isSignature: attachment.isSignature,
      },
      text: forSave ? undefined : this.extractAttachmentText(attachment),
      base64: includeBase64 || forSave ? base64 : undefined,
    };
  }

  // First-class text extraction, deliberately NOT gated by the base64-oriented
  // maxInlineBytes limit (assertAttachmentWithinInlineLimit) — that guard exists
  // to bound base64 payload size, which is a different (larger) concern than
  // returning plain extracted text. Gated instead by MAX_ATTACHMENT_TEXT_BYTES,
  // same as getAttachmentContent's own text field. PDFs have their own size
  // limit (PROTONMAIL_PDF_MAX_MB) and page limit (PROTONMAIL_PDF_MAX_PAGES) and
  // go through unpdf, which is pure JavaScript (no native binding, no install
  // script). Only this tool extracts PDF text; getAttachmentContent's text field
  // stays text/* only. DOCX, XLSX and PPTX are read in a child process (office-text.ts).
  // With PROTONMAIL_OCR_COMMAND set, images and PDF pages without text go through
  // that program; without it, both fail as before.
  async getAttachmentText(emailId: string, attachmentId: string): Promise<{
    emailId: string;
    attachment: AttachmentContentResult["attachment"];
    text?: string;
    pdf?: { totalPages: number; extractedPages: number; omittedPages: number; truncated: boolean; ocrPages?: number; ocrError?: string };
    document?: { format: OfficeKind; truncated: boolean };
    ocr?: { truncated: boolean };
  }> {
    const attachment = await this.getParsedAttachment(emailId, attachmentId);
    const hasContent = Boolean(attachment.content && attachment.content.length > 0);
    const contentType = mimeHeaderString(attachment.contentType).toLowerCase() || undefined;
    if (hasContent && looksLikePdf(attachment.content, contentType, attachment.filename)) {
      return { emailId, attachment: attachmentSummary(attachment), ...(await this.extractPdfAttachmentText(attachment, attachmentId)) };
    }
    const office = hasContent ? officeKind(attachment.content, contentType, attachment.filename) : undefined;
    if (office) {
      return { emailId, attachment: attachmentSummary(attachment), ...(await this.extractOfficeAttachmentText(attachment, office, attachmentId)) };
    }
    const ocrCommand = this.config.runtime?.ocrCommand;
    const imageExtension = ocrImageExtension(contentType);
    if (ocrCommand && imageExtension && hasContent) {
      return { emailId, attachment: attachmentSummary(attachment), ...(await this.ocrImageAttachment(attachment, imageExtension, ocrCommand, attachmentId)) };
    }
    const text = this.extractAttachmentText(attachment);
    if (text === undefined) {
      const reason =
        !attachment.content || attachment.content.length === 0
          ? "the attachment is empty"
          : attachment.content.length > MAX_ATTACHMENT_TEXT_BYTES
            ? `it exceeds the ${MAX_ATTACHMENT_TEXT_BYTES} byte text-extraction limit`
            : `its content type (${attachment.contentType ?? "unknown"}) is not a supported text format`;
      throw new Error(`Cannot extract text from attachment ${attachmentId}: ${reason}. Use get_attachment_content or save_attachment instead.`);
    }

    return {
      emailId,
      attachment: attachmentSummary(attachment),
      text,
    };
  }

  private async extractPdfAttachmentText(
    attachment: { content: Buffer },
    attachmentId: string,
  ): Promise<{
    text: string;
    pdf: { totalPages: number; extractedPages: number; omittedPages: number; truncated: boolean; ocrPages?: number; ocrError?: string };
  }> {
    const maxMb = this.config.runtime?.pdfMaxMb ?? DEFAULT_PDF_MAX_MB;
    if (attachment.content.length > maxMb * 1024 * 1024) {
      const sizeMb = (attachment.content.length / (1024 * 1024)).toFixed(1);
      throw new Error(
        `Cannot extract text from attachment ${attachmentId}: the PDF is ${sizeMb} MB, above the ${maxMb} MB limit for PDF text extraction (PROTONMAIL_PDF_MAX_MB). Use save_attachment instead.`,
      );
    }
    const maxPages = this.config.runtime?.pdfMaxPages ?? DEFAULT_PDF_MAX_PAGES;
    const ocrCommand = this.config.runtime?.ocrCommand;
    try {
      const result = await extractPdfText(attachment.content, { maxPages, ocrPages: ocrCommand ? OCR_MAX_PDF_PAGES : 0 });
      const pdf = {
        totalPages: result.totalPages,
        extractedPages: result.extractedPages,
        omittedPages: result.omittedPages,
        truncated: result.truncated,
      };
      if (!ocrCommand || !result.pageTexts || !result.pageImages?.length) return { text: result.text, pdf };

      const pageTexts = [...result.pageTexts];
      const hasTextLayer = pageTexts.some((pageText) => pageText.trim());
      try {
        for (const { page, png } of result.pageImages) {
          pageTexts[page - 1] = (await runOcr(ocrCommand, png, ".png")).text;
        }
      } catch (error) {
        if (!(error instanceof OcrError)) throw error;
        // Pages with a text layer are still worth returning; a scan-only PDF has nothing without OCR.
        if (hasTextLayer) return { text: result.text, pdf: { ...pdf, ocrError: error.message } };
        throw new Error(`Cannot extract text from attachment ${attachmentId}: the PDF has no text layer and OCR failed. ${error.message} Use get_attachment_content or save_attachment instead.`);
      }
      if (!pageTexts.some((pageText) => pageText.trim())) {
        throw new Error(`Cannot extract text from attachment ${attachmentId}: the PDF has no text layer and OCR found no text in it. Use get_attachment_content or save_attachment instead.`);
      }
      return { text: formatPdfPages(pageTexts, result.totalPages, maxPages), pdf: { ...pdf, ocrPages: result.pageImages.length } };
    } catch (error) {
      if (error instanceof PdfTextError) {
        throw new Error(`Cannot extract text from attachment ${attachmentId}: ${error.message} Use get_attachment_content or save_attachment instead.`);
      }
      throw error;
    }
  }

  private async extractOfficeAttachmentText(
    attachment: { content: Buffer },
    kind: OfficeKind,
    attachmentId: string,
  ): Promise<{ text: string; document: { format: OfficeKind; truncated: boolean } }> {
    try {
      const result = await extractOfficeTextAsync(attachment.content, kind);
      const text = result.truncated ? `${result.text}\n\n--- Truncated: the document's text is longer than this ---` : result.text;
      return { text, document: { format: result.format, truncated: result.truncated } };
    } catch (error) {
      if (error instanceof OfficeTextError) {
        throw new Error(`Cannot extract text from attachment ${attachmentId}: ${error.message} Use get_attachment_content or save_attachment instead.`);
      }
      throw error;
    }
  }

  private async ocrImageAttachment(
    attachment: { content: Buffer },
    extension: string,
    command: string,
    attachmentId: string,
  ): Promise<{ text: string; ocr: { truncated: boolean } }> {
    let result: { text: string; truncated: boolean };
    try {
      result = await runOcr(command, attachment.content, extension);
    } catch (error) {
      if (error instanceof OcrError) {
        throw new Error(`Cannot extract text from attachment ${attachmentId}: ${error.message} Use get_attachment_content or save_attachment instead.`);
      }
      throw error;
    }
    if (!result.text) {
      throw new Error(`Cannot extract text from attachment ${attachmentId}: OCR found no text in the image. Use get_attachment_content to look at it instead.`);
    }
    return { text: result.text, ocr: { truncated: result.truncated } };
  }

  // Bounded text of the PDF and Office attachments of one message, for the index (PROTONMAIL_INDEX_ATTACHMENTS).
  // No OCR here: it is too slow to run on every synced message. A document that cannot be read is not indexed.
  private async extractDocumentSearchText(parsed: ParsedMail): Promise<string | undefined> {
    const maxPdfBytes = (this.config.runtime?.pdfMaxMb ?? DEFAULT_PDF_MAX_MB) * 1024 * 1024;
    const parts: string[] = [];
    let total = 0;
    let attempts = 0;
    let bytes = 0;
    let skipped = 0;
    const deadline = Date.now() + INDEX_MESSAGE_DOCUMENT_MS;
    for (const attachment of parsed.attachments ?? []) {
      const room = Math.min(INDEX_DOCUMENT_TEXT_MAX_CHARS, INDEX_MESSAGE_DOCUMENT_TEXT_MAX_CHARS - total);
      const content = attachment.content;
      if (!content || content.length === 0) continue;
      const contentType = mimeHeaderString(attachment.contentType).toLowerCase() || undefined;
      const filename = attachmentHeaderStrings(attachment).filename;
      let text: string | undefined;
      try {
        const kind = officeKind(content, contentType, filename);
        if (!kind && !looksLikePdf(content, contentType, filename)) continue;
        // Count failed attempts too. Background indexing must not wait behind interactive parser jobs.
        const remaining = deadline - Date.now() - (kind ? 0 : PDF_JOB_GRACE_MS);
        if (room <= 0 || attempts >= INDEX_MESSAGE_DOCUMENT_LIMIT || bytes + content.length > INDEX_MESSAGE_DOCUMENT_BYTES
          || remaining <= 0 || (!kind && content.length > maxPdfBytes)) {
          skipped++;
          continue;
        }
        attempts++;
        bytes += content.length;
        if (kind) {
          text = (await extractOfficeTextAsync(content, kind, { maxChars: room, timeoutMs: Math.min(remaining, OFFICE_EXTRACTION_TIMEOUT_MS), noQueue: true })).text;
        } else {
          const pdf = await extractPdfText(content, { maxPages: INDEX_PDF_MAX_PAGES, timeoutMs: Math.min(remaining, INDEX_PDF_TIMEOUT_MS), noQueue: true });
          text = pdf.text
            .split("\n")
            .filter((line) => !/^--- (?:Page \d+ of \d+|Truncated: .*) ---$/.test(line))
            .join("\n");
        }
      } catch (error) {
        if ((error instanceof PdfTextError || error instanceof OfficeTextError) && error.reason === "busy") skipped++;
        continue;
      }
      const bounded = text ? previewText(text, room) : undefined;
      if (bounded) {
        parts.push(bounded);
        total += bounded.length;
      }
    }
    if (skipped) this.log.warn("Document indexing budget reached", "SimpleIMAPService", { attempts, bytes, skipped });
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  async saveAttachment(
    emailId: string,
    attachmentId: string,
    outputPath?: string,
  ): Promise<AttachmentContentResult> {
    const attachment = await this.getParsedAttachment(emailId, attachmentId);
    return this.writeAttachmentToPath(emailId, attachment, outputPath);
  }

  /** Re-FETCH flags after a STORE op and return any flags the server silently dropped. */
  private async verifyFlags(
    client: ImapFlow,
    uid: number,
    expectedFlags: string[],
    expectPresent: boolean,
  ): Promise<string[]> {
    const notApplied: string[] = [];
    const msg = await client.fetchOne(String(uid), { flags: true }, { uid: true });
    // imapflow 2 types fetchOne as FetchMessageObject | false | undefined: false when the
    // message does not exist, undefined when no mailbox is selected. Neither is a message.
    if (!msg) {
      // IMAP's STORE command silently no-ops for a UID that doesn't exist —
      // no error, no exception — so the preceding messageFlagsAdd/Remove
      // call above already "succeeded" against nothing. This re-FETCH is
      // the only signal that the target never existed at all; treating it
      // as "best-effort, ignore" (the old behavior) made every flag
      // operation on a stale/wrong/nonexistent UID silently report success
      // with an empty notApplied — found live via batch_email_action on a
      // deliberately-fake UID.
      throw new Error(`Email not found for uid ${uid} in ${client.mailbox && "path" in client.mailbox ? client.mailbox.path : "mailbox"}`);
    }
    if (msg.flags) this.reportChange(client, { flags: [{ uid, flags: [...msg.flags] }] });
    const actual = new Set(Array.from(msg.flags ?? []).map((f: string) => f.toLowerCase()));
    for (const flag of expectedFlags) {
      const present = actual.has(flag.toLowerCase());
      if (expectPresent && !present) notApplied.push(flag);
      if (!expectPresent && present) notApplied.push(flag);
    }
    return notApplied;
  }

  async markEmailRead(emailId: string, isRead = true, uidValidity?: string): Promise<{
    emailId: string;
    folder: string;
    uid: number;
    isRead: boolean;
    notApplied: string[];
  }> {
    // The id's own embedded uidValidity (parsed above) is the actual source
    // of protection — the `uidValidity` parameter only tightens it further
    // for a caller with some other reason to supply one. Previously this was
    // backwards: a caller that omitted the parameter (e.g. cli.ts, which
    // never threaded it) got zero staleness protection even though the id it
    // passed in already carried a perfectly valid generation. Found live:
    // delete_email's CLI shortcut on a generation-1 id against a
    // generation-2 mailbox deleted the message with no error.
    const { folder, uid, uidValidity: idUidValidity } = parseEmailId(emailId);
    const expectedUidValidity = uidValidity ?? idUidValidity;
    let notApplied: string[] = [];

    await this.withTimeout(
      () => this.withMailbox(folder, false, async (client) => {
        this.assertMailboxUidValidity(client, expectedUidValidity);
        if (isRead) {
          await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
        } else {
          await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true });
        }
        notApplied = await this.verifyFlags(client, uid, ["\\Seen"], isRead);
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms marking email read for ${emailId}`,
    );

    // Only reflect the change locally if verifyFlags actually confirmed the
    // server applied it — updateCachedMessage previously ran unconditionally,
    // caching the *requested* isRead even when notApplied said the server
    // silently no-op'd it, which would have handed a stale/wrong isRead to
    // any future caller of a cache-backed read path.
    if (notApplied.length === 0) {
      // \Seen changes the folder's unseen count — createFolder/renameFolder/
      // deleteFolder already invalidate this cache for count-affecting
      // changes; this mutation was missing from that set, so get_folders
      // kept reporting a stale unseen count until something else happened
      // to force-refresh it.
      this.folderCache = undefined;
      this.updateCachedMessage(emailId, (email) => ({ ...email, isRead }));
    }
    return { emailId, folder, uid, isRead, notApplied };
  }

  async starEmail(emailId: string, isStarred = true, uidValidity?: string): Promise<{
    emailId: string;
    folder: string;
    uid: number;
    isStarred: boolean;
    notApplied: string[];
  }> {
    // Same reasoning as markEmailRead above: the id's own embedded
    // uidValidity is what actually protects this call, the parameter only
    // tightens it further.
    const { folder, uid, uidValidity: idUidValidity } = parseEmailId(emailId);
    const expectedUidValidity = uidValidity ?? idUidValidity;
    let notApplied: string[] = [];

    await this.withTimeout(
      () => this.withMailbox(folder, false, async (client) => {
        this.assertMailboxUidValidity(client, expectedUidValidity);
        if (isStarred) {
          await client.messageFlagsAdd(String(uid), ["\\Flagged"], { uid: true });
        } else {
          await client.messageFlagsRemove(String(uid), ["\\Flagged"], { uid: true });
        }
        notApplied = await this.verifyFlags(client, uid, ["\\Flagged"], isStarred);
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms starring email ${emailId}`,
    );

    // Same reasoning as markEmailRead above: only cache the requested state
    // once verifyFlags has actually confirmed the server applied it.
    if (notApplied.length === 0) {
      this.updateCachedMessage(emailId, (email) => ({ ...email, isStarred }));
    }
    return { emailId, folder, uid, isStarred, notApplied };
  }

  // Every move in this service goes through withMoveGuard and moveGuarded. Proton Bridge takes a message out of the
  // destination before adding it there again, and taking it out of Trash or Drafts deletes it for good. One message
  // can sit in several folders (a mail sent to yourself is in INBOX and Sent), so a folder that already holds its
  // Message-ID must not be given it a second time.
  private async withMoveGuard<T>(target: string, run: (guard: MoveGuard) => Promise<T>, readTimeoutMs = BULK_BATCH_TIMEOUT_MS): Promise<T> {
    const destructive = normalizeFolderPath(target) === "drafts" || (await this.isTrashFolder(target)) === true;
    if (!destructive) return run({ target, sent: new HeldMessages(), unsure: new Set(), lost: new Map() });
    // One at a time: two calls that both look before either moves would both move.
    const turn = this.guardedMoves.then(async () => {
      this.assertStillWanted();
      const guarded = async (): Promise<T> => {
        const held = await this.withTimeout(
          () => this.readHeld(target),
          readTimeoutMs,
          `Timed out reading ${target} before moving into it. Nothing was moved.`,
        );
        const key = normalizeFolderPath(target);
        const lost = this.lostMoves.get(key) ?? new Map<string, LostMove>();
        this.lostMoves.set(key, lost);
        for (const [name, { message, client }] of lost) {
          const closed = this.closedAt.get(client);
          const expired = closed !== undefined && Date.now() - closed > LOST_MOVE_EXPIRY_MS;
          if (expired || held.match(message) === "same") lost.delete(name);
        }
        return run({ target, held, sent: new HeldMessages(), unsure: new Set(), lost });
      };
      // The same for another server process on this data directory.
      if (!this.config.dataDir) return guarded();
      let locked = false;
      try {
        return await withFileLock(join(this.config.dataDir, "move-guard"), () => {
          locked = true;
          return guarded();
        }, MOVE_LOCK_MAX_HELD_MS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (locked || !["EACCES", "EPERM", "EROFS"].includes(code)) throw error;
        if (!this.moveLockUnavailable) {
          this.moveLockUnavailable = true;
          this.log.warn("The data directory is not writable, so moves are not serialized across server processes", "IMAPService", error);
        }
        return guarded();
      }
    });
    this.guardedMoves = turn.catch(() => {});
    return turn;
  }

  /**
   * What `target` holds. Read in full once, then only what was added: UIDVALIDITY, UIDNEXT and the message count say
   * whether that is enough. Fails when the folder answers with fewer messages than it lists.
   */
  private async readHeld(target: string): Promise<HeldMessages> {
    const query = { uid: true, envelope: true, size: true, internalDate: true };
    return this.withMailbox(target, true, async (client) => {
      const status = (await client.status(target, { messages: true, uidNext: true, uidValidity: true }).catch(() => undefined)) || undefined;
      const validity = status?.uidValidity?.toString();
      const next = status?.uidNext;
      const count = status?.messages;
      const key = normalizeFolderPath(target);
      const cached = this.heldCache.get(key);
      if (cached && validity === cached.validity && next !== undefined && count !== undefined && next >= cached.next) {
        let added = 0;
        const awaited = new Set(cached.arriving);
        if (next > cached.next) {
          for await (const message of client.fetch(`${cached.next}:*`, query, { uid: true })) {
            if (message.uid < cached.next) continue; // "n:*" names the last message even when it is older than n
            cached.held.add(identityOf(message));
            awaited.delete(message.uid);
            added += 1;
          }
        }
        // Anything missing from the sum means a message left the folder, and it may be moved there again.
        if (count === cached.count + added && awaited.size === 0) {
          cached.arriving = [];
          cached.next = next;
          cached.count = count;
          return cached.held;
        }
      }
      this.heldCache.delete(key);
      const held = new HeldMessages();
      const uids = await client.search({ all: true }, { uid: true });
      if (!Array.isArray(uids)) throw new Error(`Could not list ${target}, so nothing was moved there`);
      const unread = new Set(uids);
      if (uids.length > 0) {
        for await (const message of client.fetch("1:*", query, { uid: true })) {
          unread.delete(message.uid);
          held.add(identityOf(message));
        }
      }
      if (unread.size > 0) {
        throw new Error(`Only ${uids.length - unread.size} of ${uids.length} messages in ${target} could be read, so nothing was moved there.`);
      }
      // A STATUS count that lags behind would let a later, equal count pass for "nothing left".
      if (validity !== undefined && next !== undefined && count === uids.length) this.heldCache.set(key, { validity, next, count, held, arriving: [] });
      return held;
    });
  }

  /** Throws when the call this runs for has already stopped waiting. */
  private assertStillWanted(): void {
    for (let scope = this.callScope.getStore(); scope; scope = scope.outer) {
      if (scope.expired) throw new Error("Not done: the call had already timed out before its turn came.");
    }
  }

  /**
   * Call with `source` locked. `skipped` holds the uids the target already has, `refused` those left where they are for
   * the reason given; `moved` is absent when none was sent.
   */
  private async moveGuarded(client: ImapFlow, source: string, uids: number[], guard: MoveGuard) {
    const skipped = new Set<number>();
    const refused = new Map<number, string>();
    const claimed = new Map<string, MoveIdentity>();
    const taken: MoveIdentity[] = [];
    const from = `${normalizeFolderPath(guard.target)}\n${normalizeFolderPath(source)}\n`;
    let sending = uids;
    if (guard.held) {
      const found = new Map<number, MoveIdentity>();
      for await (const message of client.fetch(uids.join(","), { uid: true, envelope: true, size: true, internalDate: true }, { uid: true })) {
        found.set(message.uid, identityOf(message));
      }
      const ontoItself = normalizeFolderPath(source) === normalizeFolderPath(guard.target);
      const inThisMove = new HeldMessages();
      sending = uids.filter((uid) => {
        const message = found.get(uid);
        if (!message) {
          refused.set(uid, `Email not found for uid ${uid}`);
          return false;
        }
        const inHeld = ontoItself ? "same" : guard.held!.match(message);
        const inSent = guard.sent.match(message);
        const inTarget = inHeld === "same" || inSent === "same" ? "same" : inHeld ?? inSent;
        const match = inTarget ?? inThisMove.match(message);
        if (match === "same") {
          // A folder shows a message once, so a second one like it from the same folder is a message of its own.
          if (!ontoItself && (!inTarget || this.movedFrom.has(from + JSON.stringify(message)))) refused.set(uid, twinNote(source, guard.target));
          else skipped.add(uid);
          return false;
        }
        const keys = identityKeys(message);
        if (match === "unconfirmed" || keys.some((key) => guard.unsure.has(key) || guard.lost.has(key))) {
          refused.set(uid, match ? unconfirmedNote(guard.target) : unsureNote(guard.target));
          return false;
        }
        inThisMove.add(message);
        taken.push(message);
        for (const key of keys) claimed.set(key, message);
        return true;
      });
    }
    if (sending.length === 0) return { skipped, refused, moved: undefined };
    this.assertStillWanted();
    for (const [key, message] of claimed) {
      guard.unsure.add(key);
      guard.lost.set(key, { message, client });
    }
    // Out of the cache while the outcome is open: a move that fails part-way leaves the listing wrong.
    const key = normalizeFolderPath(guard.target);
    const cached = guard.held ? this.heldCache.get(key) : undefined;
    if (guard.held) this.heldCache.delete(key);
    const moved = (await client.messageMove(sending.join(","), guard.target, { uid: true })) ?? false;
    if (moved !== false) {
      // A UID missing from the map was not moved. Only a server without UIDPLUS sends no map.
      const { uidMap } = moved;
      const removed = uidMap ? sending.filter((uid) => uidMap.has(uid)) : client.capabilities?.has("UIDPLUS") ? [] : sending;
      this.reportChange(client, { removed, movedTo: { folder: moved.destination, uidValidity: moved.uidValidity?.toString(), uids: uidMap } });
      for (const key of claimed.keys()) guard.unsure.delete(key);
      for (const message of taken) {
        guard.sent.add(message);
        this.movedFrom.add(from + JSON.stringify(message));
      }
      // Without the new UIDs there is nothing to check the next read against, so it reads everything.
      const arrived = sending.map((uid) => moved.uidMap?.get(uid)).filter((uid) => uid !== undefined);
      if (cached && arrived.length === sending.length && moved.uidValidity?.toString() === cached.validity) {
        cached.arriving.push(...arrived);
        this.heldCache.set(key, cached);
      }
    }
    // `false` on a live connection is the server's answer, so nothing is left running there.
    if (moved !== false || client.usable) for (const key of claimed.keys()) guard.lost.delete(key);
    return { skipped, refused, moved };
  }

  async moveEmail(emailId: string, targetFolder: string, uidValidity?: string): Promise<{
    emailId: string;
    sourceEmailId: string;
    fromFolder: string;
    targetFolder: string;
    uid: number;
    targetUid?: number;
    targetEmailId?: string;
    alreadyInTarget?: true;
    note?: string;
  }> {
    // Same reasoning as markEmailRead above: the id's own embedded
    // uidValidity is what actually protects this call, the parameter only
    // tightens it further. archiveEmail/trashEmail/restoreEmail all delegate
    // to this method, so they inherit the same protection.
    const { folder, uid, uidValidity: idUidValidity } = parseEmailId(emailId);
    const expectedUidValidity = uidValidity ?? idUidValidity;
    let targetUid: number | undefined;
    let targetFolderUidValidity: string | undefined;

    let alreadyInTarget = false;

    await this.withMoveGuard(targetFolder, (guard) => this.withTimeout(
      () => this.withMailbox(folder, false, async (client) => {
        this.assertMailboxUidValidity(client, expectedUidValidity);
        const { skipped, refused, moved } = await this.moveGuarded(client, folder, [uid], guard);
        const reason = refused.get(uid);
        if (reason) throw new Error(reason);
        if (skipped.has(uid)) {
          alreadyInTarget = true;
          return;
        }
        if (!moved) {
          throw new Error(`Server did not move email ${emailId} to ${targetFolder}`);
        }
        targetUid = moved.uidMap?.get(uid);
        // `moved === false` above only catches an empty/invalid range given to
        // the client, not a UID that's syntactically valid but doesn't match
        // any message on the server — IMAP's MOVE command silently succeeds
        // with nothing moved in that case (same class of bug just fixed in
        // verifyFlags). Without this check the caller got a success-shaped
        // response with no `error` field, just a silently-missing targetUid,
        // making move_email on a stale/wrong/nonexistent id look like it
        // worked. Found live via move_email on a deliberately-fake UID.
        // `uidMap` is only populated when the server has UIDPLUS (Proton
        // Bridge does, confirmed live) — gate on that capability so a server
        // without it doesn't get a false failure here for a move that
        // actually succeeded.
        if (targetUid === undefined && client.capabilities.has("UIDPLUS")) {
          throw new Error(`Email not found for id ${emailId}`);
        }
        // targetEmailId (below) must embed the *target* folder's own
        // UIDVALIDITY, not the source folder's — they're different mailboxes
        // and can carry unrelated values. STATUS works against a
        // non-selected mailbox (same primitive getFolderStats already uses),
        // so this doesn't require a second SELECT/lock on targetFolder.
        // Best-effort: a failure here shouldn't fail an otherwise-successful
        // move, it just means the returned targetEmailId falls back to the
        // no-uidValidity (still fully valid, just not staleness-checkable)
        // format, same as it always did before this field existed.
        targetFolderUidValidity = moved.uidValidity?.toString();
        if (targetUid !== undefined && !targetFolderUidValidity) {
          // imapflow 2.1 types status() as `false | StatusObject`; treat false like a failed lookup.
          const targetStatus = (await client
            .status(targetFolder, { uidValidity: true })
            .catch(() => undefined)) || undefined;
          targetFolderUidValidity = targetStatus?.uidValidity?.toString();
        }
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms moving email ${emailId} to ${targetFolder}. The outcome is unknown: the server may have completed the move, so check both folders before retrying.`,
    ));

    if (alreadyInTarget) {
      return { emailId, sourceEmailId: emailId, fromFolder: folder, targetFolder, uid, alreadyInTarget: true, note: alreadyThereNote(targetFolder) };
    }

    const cached = this.messageCache.get(emailId);
    this.messageCache.delete(emailId);
    const targetEmailId = targetUid ? createEmailId(targetFolder, targetUid, targetFolderUidValidity) : undefined;
    if (cached && targetUid && targetEmailId) {
      this.messageCache.set(targetEmailId, {
        ...cached,
        id: targetEmailId,
        folder: targetFolder,
        uid: targetUid,
      });
      this.capMessageCache();
    }
    // A move changes the message count of both the source and target
    // folder — see the markEmailRead comment above for the same
    // previously-missing invalidation.
    this.folderCache = undefined;
    this.lastSyncAt = new Date().toISOString();

    return {
      emailId,
      sourceEmailId: emailId,
      fromFolder: folder,
      targetFolder,
      uid,
      targetUid,
      targetEmailId,
    };
  }

  private async deleteUids(client: ImapFlow, uids: number[]): Promise<boolean> {
    const deleted = await client.messageDelete(uids.join(","), { uid: true });
    if (deleted) this.reportChange(client, { removed: uids });
    return deleted;
  }

  async deleteEmail(emailId: string, uidValidity?: string): Promise<{
    emailId: string;
    folder: string;
    uid: number;
    deleted: true;
  }> {
    // Same reasoning as markEmailRead above: the id's own embedded
    // uidValidity is what actually protects this call, the parameter only
    // tightens it further.
    const { folder, uid, uidValidity: idUidValidity } = parseEmailId(emailId);
    const expectedUidValidity = uidValidity ?? idUidValidity;

    await this.withTimeout(
      () => this.withMailbox(folder, false, async (client) => {
        this.assertMailboxUidValidity(client, expectedUidValidity);
        // messageDelete's own truthy/falsy result only reflects whether the
        // server accepted the EXPUNGE command, not whether any message
        // actually matched — a nonexistent UID's preceding \Deleted flag add
        // is itself a silent no-op (same class of bug fixed elsewhere in
        // this file), so EXPUNGE legitimately "succeeds" having deleted
        // nothing. This is the most severe instance of that bug class since
        // deletion is irreversible: found live, delete_email on a
        // deliberately-fake UID reported deleted:true. Confirm the message
        // actually exists before issuing a permanent delete against it.
        const exists = await client.fetchOne(String(uid), { uid: true }, { uid: true });
        if (!exists) {
          throw new Error(`Email not found for id ${emailId}`);
        }
        this.assertStillWanted();
        const deleted = await this.deleteUids(client, [uid]);
        if (!deleted) {
          throw new Error(`Server did not delete email ${emailId}`);
        }
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms deleting email ${emailId}`,
    );

    this.messageCache.delete(emailId);
    // Deletion changes the folder's message count — see the markEmailRead
    // comment above for the same previously-missing invalidation.
    this.folderCache = undefined;
    this.lastSyncAt = new Date().toISOString();

    return {
      emailId,
      folder,
      uid,
      deleted: true,
    };
  }

  async updateMessageLabels(
    emailId: string,
    labelsToAdd: string[],
    labelsToRemove: string[],
    uidValidity?: string,
  ): Promise<{ emailId: string; added: string[]; removed: string[]; notFound: string[]; failedLabels?: string[]; ambiguousLabels?: string[] }> {
    // Same reasoning as markEmailRead above: the id's own embedded
    // uidValidity is what actually protects this call, the parameter only
    // tightens it further.
    const { folder, uid, uidValidity: idUidValidity } = parseEmailId(emailId);
    let expectedUidValidity = uidValidity ?? idUidValidity;
    const added: string[] = [];
    const removed: string[] = [];
    const notFound: string[] = [];
    const failedLabels: string[] = [];
    const ambiguousLabels: string[] = [];

    // Retrieve the Message-ID header once (needed for label removal lookup).
    // Also doubles as an existence check: messageCopy's own `result ===
    // false` check below only catches an empty/invalid range, not a
    // syntactically valid UID that doesn't match any message — IMAP's COPY
    // command silently "succeeds" with nothing copied in that case (same
    // class of bug as markEmailRead/moveEmail/bulkUpdateFlags). Without
    // failing here first, a fake/stale UID reported added:[<label>] for
    // every label requested. Found live: update_message_labels on a
    // deliberately-fake UID against a real label folder. Checked via
    // `msg !== false` rather than a defined messageId, since a genuinely
    // existing message could still legitimately lack a Message-ID header.
    let messageId: string | undefined;
    let sourceExists = false;
    await this.withTimeout(
      () => this.withMailbox(folder, true, async (client) => {
        this.assertMailboxUidValidity(client, expectedUidValidity);
        expectedUidValidity ??= (client.mailbox || undefined)?.uidValidity?.toString();
        const msg = await client.fetchOne(String(uid), { uid: true, envelope: true }, { uid: true });
        if (msg) {
          sourceExists = true;
          messageId = msg.envelope?.messageId;
        }
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms checking existence of ${emailId}`,
    );
    if (!sourceExists) {
      throw new Error(`Email not found for id ${emailId}`);
    }

    // Add labels: COPY can partially succeed if multiple labels are added and a later COPY fails.
    for (const label of labelsToAdd) {
      const labelFolder = label.startsWith("Labels/") ? label : `Labels/${label}`;
      try {
        await this.withTimeout(
          () => this.withMailbox(folder, false, async (client) => {
            this.assertMailboxUidValidity(client, expectedUidValidity);
            const result = await client.messageCopy(String(uid), labelFolder, { uid: true });
            if (result === false) {
              throw new Error(`Server did not copy message to ${labelFolder}`);
            }
          }),
          BULK_ITEM_TIMEOUT_MS,
          `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms copying ${emailId} to ${labelFolder}`,
        );
        added.push(labelFolder);
      } catch (error) {
        if (error instanceof Error && error.message === UID_VALIDITY_MISMATCH_ERROR) throw error;
        notFound.push(labelFolder);
        failedLabels.push(labelFolder);
      }
    }

    // Remove labels: find the UID in Labels/<name> by Message-ID, then delete it
    for (const label of labelsToRemove) {
      const labelFolder = label.startsWith("Labels/") ? label : `Labels/${label}`;
      try {
        if (messageId) {
          const deleted = await this.withTimeout(
            () => this.withMailbox(labelFolder, false, async (client) => {
              const uids = await client.search({ header: { "Message-ID": messageId! } }, { uid: true });
              if (!Array.isArray(uids)) throw new Error("Label search failed");
              if (uids.length > 1) return "ambiguous";
              if (!uids.length) return false;
              if (await client.messageDelete(String(uids[0]), { uid: true }) === false) throw new Error("Label removal failed");
              return true;
            }),
            BULK_ITEM_TIMEOUT_MS,
            `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms removing ${emailId} from ${labelFolder}`,
          );
          if (deleted === "ambiguous") {
            ambiguousLabels.push(labelFolder);
            failedLabels.push(labelFolder);
          } else if (deleted) {
            removed.push(labelFolder);
          } else {
            notFound.push(labelFolder);
          }
        } else {
          failedLabels.push(labelFolder);
        }
      } catch {
        failedLabels.push(labelFolder);
      }
    }

    if (added.length > 0 || removed.length > 0) {
      // A label add/remove changes that label folder's message count — see
      // the markEmailRead comment above for the same previously-missing
      // invalidation.
      this.folderCache = undefined;
    }
    return {
      emailId, added, removed, notFound,
      failedLabels: failedLabels.length > 0 ? failedLabels : undefined,
      ambiguousLabels: ambiguousLabels.length > 0 ? ambiguousLabels : undefined,
    };
  }

  async updateMessageFlags(
    emailId: string,
    flagsToAdd: string[],
    flagsToRemove: string[],
    uidValidity?: string,
  ): Promise<{ emailId: string; added: string[]; removed: string[]; notApplied: string[] }> {
    // Same reasoning as markEmailRead above: the id's own embedded
    // uidValidity is what actually protects this call, the parameter only
    // tightens it further.
    const { folder, uid, uidValidity: idUidValidity } = parseEmailId(emailId);
    const expectedUidValidity = uidValidity ?? idUidValidity;
    let notApplied: string[] = [];

    await this.withTimeout(
      () => this.withMailbox(folder, false, async (client) => {
        this.assertMailboxUidValidity(client, expectedUidValidity);
        if (flagsToAdd.length > 0) {
          await client.messageFlagsAdd(String(uid), flagsToAdd, { uid: true });
        }
        if (flagsToRemove.length > 0) {
          await client.messageFlagsRemove(String(uid), flagsToRemove, { uid: true });
        }
        // Verify adds
        const notAppliedAdds = flagsToAdd.length > 0
          ? await this.verifyFlags(client, uid, flagsToAdd, true)
          : [];
        // Verify removes
        const notAppliedRemoves = flagsToRemove.length > 0
          ? await this.verifyFlags(client, uid, flagsToRemove, false)
          : [];
        notApplied = [...notAppliedAdds, ...notAppliedRemoves];
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms updating flags for ${emailId}`,
    );

    // \Seen (this is the generic-flags sibling of markEmailRead, which
    // already got this same fix above) changes the folder's unseen count.
    if ([...flagsToAdd, ...flagsToRemove].some((flag) => flag.toLowerCase() === "\\seen")) {
      this.folderCache = undefined;
    }
    // Unlike markEmailRead/starEmail (which know exactly which EmailSummary
    // field a \Seen/\Flagged change maps to and update it in place), this
    // method takes arbitrary flags — there's no generic way to merge them
    // into a cached EmailSummary. It previously left a stale cached copy in
    // place with no indication anything had changed; drop it instead so the
    // next read fetches fresh data rather than serving flags that no longer
    // match the server.
    const appliedSomething = flagsToAdd.some((f) => !notApplied.includes(f))
      || flagsToRemove.some((f) => !notApplied.includes(f));
    if (appliedSomething) {
      this.messageCache.delete(emailId);
    }
    return { emailId, added: flagsToAdd, removed: flagsToRemove, notApplied };
  }

  async countMessages(input: SearchEmailsInput = {}): Promise<{
    folder: string;
    count: number;
    approximate?: true;
  }> {
    // A label that names real folder(s) (Proton: "Newsletters" = Labels/Newsletters) is answered by
    // counting those folders, exactly as searchEmails does: every message in them has the label, and
    // Bridge never reports labels on the messages themselves.
    const labelFolders = await this.resolveLabelFolders(input);
    const folders = labelFolders ?? [input.folder ?? "INBOX"];
    let count = 0;
    let approximate = false;
    for (const folder of folders) {
      const counted = await this.countInFolder(folder, input, labelFolders !== undefined);
      count += counted.count;
      approximate = approximate || counted.approximate;
    }
    const folder = labelFolders ? labelFolders.join(", ") || input.folder || "INBOX" : folders[0];
    return approximate ? { folder, count, approximate: true } : { folder, count };
  }

  private async countInFolder(
    folder: string,
    input: SearchEmailsInput,
    labelIsFolder: boolean,
  ): Promise<{ count: number; approximate: boolean }> {
    // Bridge cannot match non-ASCII values: send a narrowed ASCII query and verify locally,
    // exactly as searchEmails does, so the two agree.
    const { imapInput, criteria: nonAsciiCriteria } = splitNonAsciiCriteria(input);
    const query = this.buildSearchQuery(imapInput);

    // Same local-only filters as searchEmails: IMAP SEARCH can't express them, so without
    // this they were silently dropped and the unfiltered SEARCH count was returned.
    const hasLocalOnlyFilters =
      typeof input.hasAttachment === "boolean" ||
      Boolean(input.threadId) ||
      (Boolean(input.label) && !labelIsFolder) ||
      Boolean(input.attachmentName) ||
      Boolean(input.senderDomain) ||
      Boolean(input.mailboxRole);

    let approximate = false;
    const count = await this.withMailbox(folder, true, async (client) => {
      let uids = await this.searchUids(client, query, imapInput);
      if ((!hasLocalOnlyFilters && !nonAsciiCriteria) || uids.length === 0) {
        return uids.length;
      }
      // The narrowed query can be broad; check only the newest candidates (by date, which is what
      // searchEmails ranks by: UID order does not follow date order after an import) and say so.
      const scanCap = nonAsciiCriteria ? NON_ASCII_SCAN_CAP : LOCAL_FILTER_COUNT_SCAN_CAP;
      if (uids.length > scanCap) {
        const dated: { uid: number; date: number }[] = [];
        for await (const message of client.fetch(uids, FETCH_INDEX_QUERY, { uid: true })) {
          dated.push({ uid: message.uid, date: new Date(message.internalDate ?? 0).getTime() });
        }
        uids = pickNewestUids(dated, scanCap);
        approximate = true;
      }
      // A non-ASCII free-text query is verified against the body, so it needs the source too.
      const fetchQuery = nonAsciiCriteria?.query ? FETCH_DETAIL_QUERY : FETCH_SUMMARY_QUERY;
      const uidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
      let matched = 0;
      for (let offset = 0; offset < uids.length; offset += SEARCH_FILTER_BATCH_SIZE) {
        const batch = uids.slice(offset, offset + SEARCH_FILTER_BATCH_SIZE);
        for await (const message of client.fetch(batch, fetchQuery, { uid: true })) {
          const summary = this.toSummary(folder, message, uidValidity);
          const parsed = nonAsciiCriteria?.query && message.source ? await this.parseOrSkip(message.source, summary.id) : undefined;
          if (
            matchesLocalSearchFilters(summary, input) &&
            (!nonAsciiCriteria || matchesNonAsciiCriteria(summary, nonAsciiCriteria, parsed?.text))
          ) {
            matched += 1;
          }
        }
      }
      return matched;
    });

    return { count, approximate };
  }

  async getFolderStats(folder?: string): Promise<{
    folder: string;
    total: number;
    unseen: number;
    uidNext?: number;
    uidValidity?: string;
  }> {
    const target = folder ?? "INBOX";

    return this.withMailbox(target, true, async (client) => {
      const mailbox = client.mailbox || undefined;
      // `false` (imapflow 2.1) = STATUS gave nothing; fall back to the selected mailbox's own values.
      const status = (await client.status(target, { messages: true, unseen: true, uidNext: true, uidValidity: true })) || undefined;
      return {
        folder: target,
        total: status?.messages ?? mailbox?.exists ?? 0,
        unseen: status?.unseen ?? 0,
        uidNext: status?.uidNext ?? mailbox?.uidNext,
        uidValidity: (status?.uidValidity ?? mailbox?.uidValidity)?.toString(),
      };
    });
  }

  // Lightweight, lock-free UIDVALIDITY lookup — IMAP STATUS works against a
  // mailbox that isn't currently SELECTed, so this doesn't need (and
  // deliberately avoids) taking a getMailboxLock the way withMailbox does.
  // Used at bulk-operation resolution time (resolveUidsForBulkOp) to learn
  // the folder's *current* generation once, up front, so every id in the
  // batch can be checked against that single point-in-time value rather than
  // each mutation discovering staleness independently and inconsistently
  // partway through the batch.
  async getMailboxUidValidity(folder: string): Promise<string | undefined> {
    const client = await this.ensureConnected();
    const status = (await client.status(folder, { uidValidity: true })) || undefined;
    return status?.uidValidity?.toString();
  }

  async emptyFolder(folder: string): Promise<{ folder: string; deleted: number }> {
    if (trimSlashes(folder).trim().toUpperCase() === "INBOX") {
      throw new Error("emptyFolder cannot be used on INBOX. Move messages to Trash first.");
    }

    let folderUidValidity: string | undefined;
    const uids: number[] = await this.withTimeout(
      () => this.withMailbox(folder, true, async (client) => {
        folderUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
        const found = await client.search({ all: true }, { uid: true });
        return Array.isArray(found) ? found : [];
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms listing messages to empty in ${folder}`,
    );

    if (uids.length === 0) {
      return { folder, deleted: 0 };
    }

    await this.withTimeout(
      () => this.withMailbox(folder, false, async (client) => {
        // The UIDs above were listed under one lock and are deleted under another. If the folder was
        // recreated in between, those numbers now belong to other messages.
        this.assertMailboxUidValidity(client, folderUidValidity);
        if (await this.deleteUids(client, uids) === false) throw new Error(`Server did not delete messages in ${folder}`);
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms emptying folder ${folder}`,
    );

    // Purge from cache — must reconstruct the exact same id toSummary/etc.
    // would have cached these messages under (including the folder's
    // UIDVALIDITY at the time), or a stale cache entry survives this purge.
    for (const uid of uids) {
      this.messageCache.delete(createEmailId(folder, uid, folderUidValidity));
    }
    this.folderCache = undefined;

    return { folder, deleted: uids.length };
  }

  // Not private: index.ts's bulk_delete/bulk_update_flags/bulk_update_labels
  // handlers call this directly to resolve a match/emailIds set exactly
  // once, then pass the result back in as `resolvedUids` so the dryRun and
  // real-run calls act on the identical set instead of each re-resolving
  // `match` against the live mailbox. See resolvedUids below for why: two
  // separate resolutions of the same `match` can return different UID sets
  // if the mailbox changes between them (e.g. new mail arrives), letting a
  // bulk op exceed its configured maxBatchSize. Found live: with
  // maxBatchSize 1, a first resolution returned [1], a second (between the
  // dry-run check and the real run) returned [1,2], and the real run acted
  // on both — silently exceeding the limit.
  async resolveUidsForBulkOp(
    folder: string,
    emailIds: string[] | undefined,
    match: BulkMatchCriteria | undefined,
    // Pre-fetched current UIDVALIDITY for `folder`, from a single shared
    // getMailboxUidValidity call at the top of the caller's bulk handler
    // (see index.ts's bulk_delete/bulk_update_flags/bulk_update_labels
    // cases) — reused here instead of resolveUidsForBulkOp fetching its own,
    // so the exact same point-in-time value backs both the uid resolution
    // below and index.ts's own stale-id reporting (getBulkNotFoundEmailIds).
    // Callers with no pre-fetched value (e.g. bulkMove's internal call,
    // which has no resolve-once wiring of its own) leave this undefined and
    // resolveUidsForBulkOp fetches it itself, so the staleness check below
    // still applies uniformly to every bulk entry point.
    currentUidValidity?: string,
  ): Promise<number[]> {
    if (emailIds !== undefined && match !== undefined) {
      throw new Error("Provide either emailIds or match, not both");
    }
    if (emailIds === undefined && match === undefined) {
      throw new Error("Provide either emailIds or match");
    }

    if (emailIds !== undefined) {
      const uidValidity = currentUidValidity ?? (await this.getMailboxUidValidity(folder));
      // parseEmailId throws on anything malformed. index.ts's
      // getBulkNotFoundEmailIds already expects a bad/wrong-folder id to be
      // silently excluded here and reported separately as notFound — but a
      // throw instead of a skip took the whole batch down with it. Found
      // live: bulk_move with 10 valid ids and one malformed one threw
      // "Invalid emailId" and moved none of the 10 valid ones, instead of
      // moving them and reporting just the bad one as notFound.
      //
      // Same exclude-not-throw treatment now applies to a *stale* id (one
      // whose embedded uidValidity doesn't match the folder's current
      // generation) — excluded from the uids this batch actually acts on,
      // rather than either silently resolving against the wrong-generation
      // UID or failing the whole batch over one stale entry. An id with no
      // embedded uidValidity at all (pre-this-fix format) is unverifiable,
      // not stale — same "can't check it, so don't block on it" stance
      // assertMailboxUidValidity already takes for the single-message
      // mutation path.
      return emailIds
        .map((id) => {
          try {
            return parseEmailId(id);
          } catch {
            return undefined;
          }
        })
        .filter(
          (parsed): parsed is ReturnType<typeof parseEmailId> =>
            parsed !== undefined &&
            parsed.folder === folder &&
            (parsed.uidValidity === undefined || parsed.uidValidity === uidValidity),
        )
        .map((parsed) => parsed.uid);
    }

    // match path
    const searchInput = normalizeBulkMatch(match as BulkMatchCriteria, folder);
    const query = this.buildSearchQuery(searchInput);
    const search = () =>
      this.withMailbox(folder, true, async (client) => {
        // The folder may have been recreated since the caller read its UIDVALIDITY: UIDs found now would
        // not be the messages the caller saw. Refuse instead of acting on whatever has those numbers.
        this.assertMailboxUidValidity(client, currentUidValidity);
        return this.searchUids(client, query, searchInput);
      });
    // Every bulk_* method (update_labels/update_flags/move/delete) resolves
    // its UIDs through here *before* its own try/catch starts — unlike every
    // other mutation in this file, a transient NoConnection (IDLE/connection-
    // sharing churn, see the MAX_CONSECUTIVE_FAST_IDLE_RETURNS comment above)
    // here took down the entire call, even dryRun, with no retry at all.
    // Found live via the audit log: bulk_update_labels failing outright with
    // "Connection not available" while an unrelated bulk_delete right before
    // it succeeded — same shared connection, just unlucky timing. Retry once
    // after reconnecting, mirroring mutateFolderWithReconnectCheck's idiom.
    try {
      return await search();
    } catch (error) {
      if ((error as { code?: string } | undefined)?.code !== "NoConnection") {
        throw error;
      }
      await this.disconnect().catch(() => {});
      return search();
    }
  }

  async bulkMove(input: {
    emailIds?: string[];
    match?: BulkMatchCriteria;
    folder?: string;
    targetFolder: string;
    dryRun?: boolean;
    // Pre-resolved UIDs from a single resolveUidsForBulkOp call (see its
    // comment) — when provided, skips re-resolving `match` here so the
    // dryRun preview and the real run act on the exact same set.
    resolvedUids?: number[];
    // The UIDVALIDITY `resolvedUids` was resolved under — see bulkDelete's
    // identical parameter for the full rationale.
    uidValidity?: string;
  }): Promise<BulkOperationResult> {
    const folder = input.folder?.trim() || "INBOX";
    const uids = input.resolvedUids ?? await this.resolveUidsForBulkOp(folder, input.emailIds, input.match);

    if (input.dryRun) {
      return {
        dryRun: true,
        total: uids.length,
        succeeded: 0,
        failed: 0,
        notFound: 0,
        results: [],
      };
    }

    let succeeded = 0;
    let failed = 0;
    const results: BulkOperationResult["results"] = [];

    if (uids.length > 0) {
      const uidSet = uids.join(",");
      // Captured for the source-folder emailIds built below — these
      // identify the *pre-move* message (source folder + uid), matching
      // sourceEmailId's role in the single-email moveEmail, not a
      // resolvable post-move reference, so the source folder's own
      // UIDVALIDITY (not the target's) is the correct one to embed.
      let sourceUidValidity: string | undefined;
      let targetUidValidity: string | undefined;
      try {
        let uidMap: Map<number, number> | undefined;
        let hasUidPlus = false;
        let skipped = new Set<number>();
        let refused = new Map<number, string>();
        await this.withMoveGuard(input.targetFolder, (guard) => this.withTimeout(
          () => this.withMailbox(folder, false, async (client) => {
            sourceUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
            // Re-verify the generation resolvedUids was resolved under,
            // inside the same lock the actual move runs under — see
            // bulkDelete's identical check for the full rationale.
            this.assertMailboxUidValidity(client, input.uidValidity);
            const outcome = await this.moveGuarded(client, folder, uids, guard);
            skipped = outcome.skipped;
            refused = outcome.refused;
            const moved = outcome.moved;
            if (moved === undefined) return;
            if (moved === false) {
              throw new Error(`Server did not move uid set ${uidSet}`);
            }
            uidMap = moved.uidMap;
            hasUidPlus = client.capabilities.has("UIDPLUS");
            // The new ids embed the target folder's own UIDVALIDITY (see moveEmail). Best-effort: without it the
            // id is still valid, just not checkable for staleness.
            targetUidValidity = moved.uidValidity?.toString();
            if (uidMap?.size && !targetUidValidity) {
              try {
                targetUidValidity = (await client.status(input.targetFolder, { uidValidity: true }) || undefined)?.uidValidity?.toString();
              } catch {
                // the move itself succeeded: report it with the id format that has no UIDVALIDITY
              }
            }
          }),
          BULK_BATCH_TIMEOUT_MS,
          `Timed out after ${BULK_BATCH_TIMEOUT_MS}ms moving uid set ${uidSet} The outcome is unknown: the server may have completed the move, so check the folders before retrying.`,
        ));
        for (const uid of uids) {
          const emailId = createEmailId(folder, uid, sourceUidValidity);
          const reason = refused.get(uid);
          if (reason) {
            results.push({ uid, emailId, ok: false, error: reason });
            failed++;
            continue;
          }
          if (skipped.has(uid)) {
            results.push({ uid, emailId, ok: true, alreadyInTarget: true, note: alreadyThereNote(input.targetFolder) });
            succeeded++;
            continue;
          }
          // `moved === false` above only catches an empty/invalid range,
          // not a syntactically valid UID that doesn't match any message —
          // IMAP's MOVE silently succeeds with nothing moved in that case
          // (same class of bug fixed in moveEmail/bulkUpdateFlags/
          // updateMessageLabels/deleteEmail). uidMap only reflects reality
          // when UIDPLUS is active (confirmed live on this Bridge account);
          // without it, fall back to trusting the bulk result as before —
          // no reliable per-UID signal exists on such a server. Found live:
          // bulk_move with one real id and one deliberately fake one
          // reported ok:true for both.
          if (hasUidPlus && !uidMap?.has(uid)) {
            results.push({ uid, emailId, ok: false, error: `Email not found for uid ${uid}` });
            failed++;
            continue;
          }
          this.messageCache.delete(emailId);
          const targetUid = uidMap?.get(uid);
          results.push({ uid, emailId, ok: true, ...(targetUid !== undefined ? { targetEmailId: createEmailId(input.targetFolder, targetUid, targetUidValidity) } : {}) });
          succeeded++;
        }
      } catch (err) {
        const error = this.bulkExecutionErrorMessage(err);
        for (const uid of uids) {
          const emailId = createEmailId(folder, uid, sourceUidValidity);
          results.push({ uid, emailId, ok: false, error });
          failed++;
        }
      }
    }

    if (succeeded > 0) {
      // A move changes the message count of both the source and target
      // folder — see the markEmailRead comment (near moveEmail) for the
      // same previously-missing invalidation on the single-email path.
      this.folderCache = undefined;
    }
    this.lastSyncAt = new Date().toISOString();
    return { dryRun: false, total: uids.length, succeeded, failed, notFound: 0, results };
  }

  // What undo needs before a bulk operation touches anything: each message's flags and Message-ID as they are now.
  // A UID that is not in the answer was not found.
  async snapshotMessages(folder: string, uids: number[], uidValidity?: string): Promise<Map<number, { flags: string[]; messageId?: string; internalDate?: string; size?: number }>> {
    const snapshot = new Map<number, { flags: string[]; messageId?: string; internalDate?: string; size?: number }>();
    if (uids.length === 0) return snapshot;
    await this.withTimeout(
      () => this.withMailbox(folder, true, async (client) => {
        this.assertMailboxUidValidity(client, uidValidity);
        for await (const message of client.fetch(uids.join(","), { uid: true, flags: true, envelope: true, internalDate: true, size: true }, { uid: true })) {
          snapshot.set(message.uid, { flags: Array.from(message.flags ?? []), messageId: message.envelope?.messageId, internalDate: isoDate(message.internalDate), size: message.size });
        }
      }),
      BULK_BATCH_TIMEOUT_MS,
      `Timed out after ${BULK_BATCH_TIMEOUT_MS}ms reading the messages in ${folder} before changing them. Nothing was changed.`,
    );
    return snapshot;
  }

  /**
   * Whether Sent holds this message: the same Message-ID and the same To and Cc. The Message-ID alone proves nothing
   * (every recipient knows it), so a forged message that reuses one must not be able to name other recipients.
   */
  async hasSentCopy(message: Pick<EmailDetail, "messageId" | "to" | "cc">): Promise<boolean> {
    const messageId = message.messageId;
    if (!messageId) return false;
    const folders = await this.getFolders();
    const sent = folders.find((folder) => folder.specialUse === "\\Sent")?.path ?? "Sent";
    const set = (addresses: Array<{ address?: string }> | undefined): string =>
      [...new Set((addresses ?? []).map((entry) => (entry.address ?? "").trim().toLowerCase()).filter(Boolean))].sort().join(",");
    return this.withTimeout(
      () => this.withMailbox(sent, true, async (client) => {
        // The header search matches substrings, so each hit is compared in full.
        const uids = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
        if (!Array.isArray(uids) || uids.length === 0) return false;
        const copies = await client.fetchAll(uids.slice(-10), { envelope: true }, { uid: true });
        return copies.some(({ envelope }) => envelope?.messageId === messageId && set(envelope.to) === set(message.to) && set(envelope.cc) === set(message.cc));
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms looking for a message in ${sent}`,
    );
  }

  // The messages of `folder` carrying `messageId`, with what tells two of them apart and the generation their UIDs belong to,
  // all read under one lock: how undo finds a message again after a move gave it a new UID.
  async findByMessageId(folder: string, messageId: string): Promise<{ uidValidity?: string; matches: Array<{ uid: number; internalDate?: string; size?: number }> }> {
    return this.withTimeout(
      () => this.withMailbox(folder, true, async (client) => {
        const uidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
        const found = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
        if (!Array.isArray(found) || found.length === 0) return { uidValidity, matches: [] };
        const messages = await client.fetchAll(found, { uid: true, internalDate: true, size: true }, { uid: true });
        return { uidValidity, matches: messages.map((message) => ({ uid: message.uid, internalDate: isoDate(message.internalDate), size: message.size })) };
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms looking for a message in ${folder}`,
    );
  }

  // UIDs in `folder` whose Message-ID header is `messageId`.
  async findUidsByMessageId(folder: string, messageId: string): Promise<number[]> {
    return this.withTimeout(
      () => this.withMailbox(folder, true, async (client) => {
        const found = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
        return Array.isArray(found) ? found : [];
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms looking for a message in ${folder}`,
    );
  }

  async bulkDelete(input: {
    emailIds?: string[];
    match?: BulkMatchCriteria;
    folder?: string;
    permanent?: boolean;
    dryRun?: boolean;
    // Pre-resolved UIDs from a single resolveUidsForBulkOp call (see its
    // comment) — when provided, skips re-resolving `match` here so the
    // dryRun preview and the real run act on the exact same set.
    resolvedUids?: number[];
    // The UIDVALIDITY `resolvedUids` was resolved under (index.ts's
    // currentUidValidity, fetched at the same point in time as
    // resolvedUids) — re-checked inside the mutation's own withMailbox lock
    // below via assertMailboxUidValidity, so a generation change in the gap
    // between resolution and this method actually acquiring the lock is
    // caught right there instead of silently mutating whatever now occupies
    // those UIDs under the new generation. Undefined disables the check,
    // same "can't verify it, so don't block on it" stance as everywhere
    // else assertMailboxUidValidity is used.
    uidValidity?: string;
  }): Promise<BulkOperationResult> {
    const folder = input.folder?.trim() || "INBOX";
    const uids = input.resolvedUids ?? await this.resolveUidsForBulkOp(folder, input.emailIds, input.match);

    if (input.dryRun) {
      return {
        dryRun: true,
        total: uids.length,
        succeeded: 0,
        failed: 0,
        notFound: 0,
        results: [],
      };
    }

    const trashFolder = input.permanent
      ? undefined
      : await this.resolveSpecialFolder("\\Trash", ["Trash", "INBOX.Trash"]);

    let succeeded = 0;
    let failed = 0;
    const results: BulkOperationResult["results"] = [];

    if (uids.length > 0) {
      const uidSet = uids.join(",");
      let folderUidValidity: string | undefined;
      let skipped = new Set<number>();
      let refused = new Map<number, string>();
      const timedOut = (action: string) => `Timed out after ${BULK_BATCH_TIMEOUT_MS}ms ${action} uid set ${uidSet}. The outcome is unknown: the server may have completed it, so check the folders before retrying.`;
      try {
        let existingUids: Set<number>;
        if (input.permanent || !trashFolder) {
          // messageDelete's EXPUNGE gives no reliable per-UID signal at
          // all — its truthy result only means the server accepted the
          // command, not that any given UID actually matched a message
          // (same class of bug fixed in deleteEmail). Since this branch is
          // permanent and irreversible, confirm existence with a search
          // *before* issuing the delete rather than trying to infer it
          // after the fact. Found live: bulk_delete with one real id and
          // one deliberately fake one reported ok:true for both.
          existingUids = await this.withTimeout(() => this.withMailbox(folder, true, async (client) => {
            folderUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
            const found = await client.search({ uid: uidSet }, { uid: true });
            if (!Array.isArray(found)) throw new Error(`Could not look up uid set ${uidSet}. Nothing was deleted.`);
            return new Set(found);
          }), BULK_BATCH_TIMEOUT_MS, `Timed out after ${BULK_BATCH_TIMEOUT_MS}ms looking up uid set ${uidSet}. Nothing was deleted.`);
          // Only what was seen is deleted: a UID that did not exist then may belong to mail that has arrived since.
          const confirmed = uids.filter((uid) => existingUids.has(uid));
          if (confirmed.length > 0) await this.withTimeout(() => this.withMailbox(folder, false, async (client) => {
            // Re-verify the generation resolvedUids was resolved under,
            // inside the same lock the actual delete runs under — the
            // filtering in resolveUidsForBulkOp only caught a stale id at
            // resolution time, not a mailbox change in the gap between then
            // and this lock being acquired.
            this.assertMailboxUidValidity(client, input.uidValidity ?? folderUidValidity);
            this.assertStillWanted();
            const deleted = await this.deleteUids(client, confirmed);
            if (!deleted) throw new Error(`Server did not delete uid set ${uidSet}`);
          }), BULK_BATCH_TIMEOUT_MS, timedOut("deleting"));
        } else {
          let uidMap: Map<number, number> | undefined;
          let hasUidPlus = false;
          await this.withMoveGuard(trashFolder, (guard) => this.withTimeout(() => this.withMailbox(folder, false, async (client) => {
            folderUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
            // Same lock-scoped re-check as the permanent-delete branch above.
            this.assertMailboxUidValidity(client, input.uidValidity);
            const outcome = await this.moveGuarded(client, folder, uids, guard);
            skipped = outcome.skipped;
            refused = outcome.refused;
            const moved = outcome.moved;
            if (moved === undefined) return;
            if (moved === false) throw new Error(`Server did not move uid set ${uidSet} to trash`);
            uidMap = moved.uidMap;
            hasUidPlus = client.capabilities.has("UIDPLUS");
          }), BULK_BATCH_TIMEOUT_MS, timedOut("moving")));
          // Same UIDPLUS-gated check as bulkMove — see its comment for why
          // a server lacking UIDPLUS falls back to trusting the bulk result.
          existingUids = hasUidPlus && uidMap ? new Set(uidMap.keys()) : new Set(uids);
        }
        for (const uid of uids) {
          const emailId = createEmailId(folder, uid, folderUidValidity);
          const reason = refused.get(uid);
          if (reason) {
            results.push({ uid, emailId, ok: false, error: reason });
            failed++;
            continue;
          }
          if (skipped.has(uid)) {
            results.push({ uid, emailId, ok: true, alreadyInTarget: true, note: alreadyThereNote(trashFolder!) });
            succeeded++;
            continue;
          }
          if (!existingUids.has(uid)) {
            results.push({ uid, emailId, ok: false, error: `Email not found for uid ${uid}` });
            failed++;
            continue;
          }
          this.messageCache.delete(emailId);
          results.push({ uid, emailId, ok: true });
          succeeded++;
        }
      } catch (err) {
        const error = this.bulkExecutionErrorMessage(err);
        for (const uid of uids) {
          const emailId = createEmailId(folder, uid, folderUidValidity);
          results.push({ uid, emailId, ok: false, error });
          failed++;
        }
      }
    }

    if (succeeded > 0) {
      // Deletion changes the folder's message count — see the
      // markEmailRead comment (near moveEmail) for the same
      // previously-missing invalidation on the single-email path.
      this.folderCache = undefined;
    }
    this.lastSyncAt = new Date().toISOString();
    return { dryRun: false, total: uids.length, succeeded, failed, notFound: 0, results };
  }

  async bulkUpdateFlags(input: {
    emailIds?: string[];
    match?: BulkMatchCriteria;
    folder?: string;
    flagsToAdd?: string[];
    flagsToRemove?: string[];
    dryRun?: boolean;
    // Pre-resolved UIDs from a single resolveUidsForBulkOp call (see its
    // comment) — when provided, skips re-resolving `match` here so the
    // dryRun preview and the real run act on the exact same set.
    resolvedUids?: number[];
    // The UIDVALIDITY `resolvedUids` was resolved under — see bulkDelete's
    // identical parameter for the full rationale.
    uidValidity?: string;
  }): Promise<BulkOperationResult> {
    const folder = input.folder?.trim() || "INBOX";
    const uids = input.resolvedUids ?? await this.resolveUidsForBulkOp(folder, input.emailIds, input.match);

    if (input.dryRun) {
      return {
        dryRun: true,
        total: uids.length,
        succeeded: 0,
        failed: 0,
        notFound: 0,
        results: [],
      };
    }

    const flagsToAdd = input.flagsToAdd ?? [];
    const flagsToRemove = input.flagsToRemove ?? [];
    let succeeded = 0;
    let failed = 0;
    const results: BulkOperationResult["results"] = [];

    if (uids.length > 0) {
      const uidSet = uids.join(",");
      let folderUidValidity: string | undefined;
      try {
        const notAppliedByUid = new Map<number, string[]>();
        const flagsNow: NonNullable<MailboxChange["flags"]> = [];
        await this.withMailbox(folder, false, async (client) => {
          folderUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
          // Re-verify the generation resolvedUids was resolved under,
          // inside the same lock the flag mutation runs under — see
          // bulkDelete's identical check for the full rationale.
          this.assertMailboxUidValidity(client, input.uidValidity);
          if (flagsToAdd.length > 0) {
            await client.messageFlagsAdd(uidSet, flagsToAdd, { uid: true });
          }
          if (flagsToRemove.length > 0) {
            await client.messageFlagsRemove(uidSet, flagsToRemove, { uid: true });
          }
          for await (const message of client.fetch(uidSet, { uid: true, flags: true }, { uid: true })) {
            const actual = new Set(Array.from(message.flags ?? []).map((flag: string) => flag.toLowerCase()));
            const notApplied = [
              ...flagsToAdd.filter((flag) => !actual.has(flag.toLowerCase())),
              ...flagsToRemove.filter((flag) => actual.has(flag.toLowerCase())),
            ];
            notAppliedByUid.set(message.uid, notApplied);
            if (message.flags) flagsNow.push({ uid: message.uid, flags: [...message.flags] });
          }
          this.reportChange(client, { flags: flagsNow });
        });
        for (const uid of uids) {
          const emailId = createEmailId(folder, uid, folderUidValidity);
          // A UID absent from the fetch loop above (never got a
          // notAppliedByUid entry) means the IMAP FETCH found no message
          // for it — the earlier STORE call already silently no-op'd for
          // it too (same class of bug fixed in markEmailRead/moveEmail).
          // The old code defaulted to notApplied:[] here, reporting
          // ok:true for a UID that was never actually touched. Found live
          // via bulk_update_flags with one real id and one deliberately
          // fake one.
          if (!notAppliedByUid.has(uid)) {
            results.push({ uid, emailId, ok: false, error: `Email not found for uid ${uid}` });
            failed++;
            continue;
          }
          results.push({ uid, emailId, ok: true, notApplied: notAppliedByUid.get(uid) as string[] });
          succeeded++;
        }
      } catch (err) {
        const error = this.bulkExecutionErrorMessage(err);
        for (const uid of uids) {
          const emailId = createEmailId(folder, uid, folderUidValidity);
          results.push({ uid, emailId, ok: false, error });
          failed++;
        }
      }
    }

    if (succeeded > 0 && [...flagsToAdd, ...flagsToRemove].some((flag) => flag.toLowerCase() === "\\seen")) {
      // \Seen changes the folder's unseen count — see the markEmailRead
      // comment (near moveEmail) for the same previously-missing
      // invalidation on the single-email path.
      this.folderCache = undefined;
    }
    return { dryRun: false, total: uids.length, succeeded, failed, notFound: 0, results };
  }

  async bulkUpdateLabels(input: {
    emailIds?: string[];
    match?: BulkMatchCriteria;
    folder?: string;
    labelsToAdd?: string[];
    labelsToRemove?: string[];
    dryRun?: boolean;
    // Pre-resolved UIDs from a single resolveUidsForBulkOp call (see its
    // comment) — when provided, skips re-resolving `match` here so the
    // dryRun preview and the real run act on the exact same set.
    resolvedUids?: number[];
    // The UIDVALIDITY `resolvedUids` was resolved under — see bulkDelete's
    // identical parameter for the full rationale. Takes priority over the
    // fresh getMailboxUidValidity fallback below so the per-uid recheck
    // (via updateMessageLabels's own assertMailboxUidValidity, inside its
    // withMailbox lock) verifies against the generation this batch was
    // actually resolved under, not merely whatever happens to be current
    // the instant before this loop starts.
    uidValidity?: string;
  }): Promise<BulkOperationResult> {
    const folder = input.folder?.trim() || "INBOX";
    const uids = input.resolvedUids ?? await this.resolveUidsForBulkOp(folder, input.emailIds, input.match);

    if (input.dryRun) {
      return {
        dryRun: true,
        total: uids.length,
        succeeded: 0,
        failed: 0,
        notFound: 0,
        results: [],
      };
    }

    const labelsToAdd = input.labelsToAdd ?? [];
    const labelsToRemove = input.labelsToRemove ?? [];
    let succeeded = 0;
    let failed = 0;
    const results: BulkOperationResult["results"] = [];

    // Fetched once for the whole batch rather than inside the per-uid loop
    // below — resolveUidsForBulkOp already validated every uid against this
    // exact generation at resolution time; re-passing that same value into
    // each updateMessageLabels call below is a cheap, no-extra-round-trip
    // defense-in-depth recheck (updateMessageLabels's own withMailbox call
    // re-verifies it against the *live* mailbox at execution time), not a
    // second independent resolution.
    const folderUidValidity = input.uidValidity ?? await this.getMailboxUidValidity(folder).catch(() => undefined);

    // Unlike bulkDelete/bulkUpdateFlags (one command mutating the whole uid
    // set under a single withMailbox lock), labels are applied per-uid,
    // each under its own lock via updateMessageLabels. So a lock-scoped
    // generation mismatch can only be caught per-uid, not once up front —
    // but per the same "fail the whole batch, not just this id" contract,
    // once one is caught the rest of the batch is aborted too rather than
    // silently continuing to mutate under a mailbox that's no longer the
    // one this batch was resolved against.
    let batchAborted = false;
    for (const uid of uids) {
      const emailId = createEmailId(folder, uid, folderUidValidity);
      if (batchAborted) {
        results.push({ uid, emailId, ok: false, error: this.bulkExecutionErrorMessage(new Error(UID_VALIDITY_MISMATCH_ERROR)) });
        failed++;
        continue;
      }
      try {
        // updateMessageLabels never throws for a failed COPY/removal — it
        // catches per-label and reports failures via its own return value
        // (notFound/failedLabels) so a partial failure across several
        // labels doesn't take the whole call down. Discarding that return
        // value (as this used to) meant every item that didn't outright
        // crash was reported ok:true, even one where every single requested
        // label silently failed to apply. Found live: bulk_update_labels
        // adding a brand-new label reported ok:true for an item whose label
        // folder was never actually created — get_folders afterward showed
        // no such folder at all.
        const result = await this.withTimeout(
          () => this.updateMessageLabels(emailId, labelsToAdd, labelsToRemove, folderUidValidity),
          BULK_ITEM_TIMEOUT_MS,
          `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms updating labels for ${emailId}`,
        );
        if (result.failedLabels && result.failedLabels.length > 0) {
          results.push({
            uid,
            emailId,
            ok: false,
            error: `Failed to apply: ${result.failedLabels.join(", ")}` +
              (result.ambiguousLabels?.length ? ` (ambiguous Message-ID in ${result.ambiguousLabels.join(", ")})` : ""),
          });
          failed++;
        } else {
          results.push({ uid, emailId, ok: true });
          succeeded++;
        }
      } catch (err) {
        if (err instanceof Error && err.message === UID_VALIDITY_MISMATCH_ERROR) {
          batchAborted = true;
        }
        results.push({ uid, emailId, ok: false, error: this.bulkExecutionErrorMessage(err) });
        failed++;
      }
    }

    return { dryRun: false, total: uids.length, succeeded, failed, notFound: 0, results };
  }

  async topSenders(input: {
    folder?: string;
    since?: string;
    before?: string;
    limit?: number;
    scanLimit?: number;
    excludeSelf?: boolean;
  }): Promise<{ folder: string; scanned: number; senders: SenderFrequency[] }> {
    const folder = input.folder?.trim() || "INBOX";
    const scanLimit = input.scanLimit ?? 5000;
    const topLimit = input.limit ?? 20;
    const selfAddress = this.config.smtp.username.toLowerCase();

    const searchInput: SearchEmailsInput = {
      folder,
      dateFrom: input.since,
      dateTo: input.before,
    };
    const query = this.buildSearchQuery(searchInput);

    const uids = await this.withMailbox(folder, true, (client) => this.searchUids(client, query, searchInput));

    const page = uids.slice(-scanLimit);
    if (page.length === 0) {
      return { folder, scanned: 0, senders: [] };
    }

    const uidSet = page.join(",");
    const freq = new Map<string, SenderFrequency>();

    await this.withMailbox(folder, true, async (client) => {
      for await (const message of client.fetch(uidSet, FETCH_SUMMARY_QUERY, { uid: true })) {
        const fromAddrs = mapEnvelopeAddresses(message.envelope?.from);
        if (fromAddrs.length === 0) continue;
        const addr = (fromAddrs[0].address ?? "").toLowerCase();
        if (!addr) continue;
        // isSelfAddress also normalizes "+tag" plus-addressing — a bare
        // `=== selfAddress` missed a self-sent message from
        // "user+tag@domain" (configured account: "user@domain"), showing it
        // as received-from-a-stranger instead of self.
        const isSelf = isSelfAddress(addr, selfAddress);
        if (input.excludeSelf && isSelf) continue;
        const existing = freq.get(addr);
        if (existing) {
          existing.count++;
        } else {
          freq.set(addr, {
            address: addr,
            name: fromAddrs[0].name,
            count: 1,
            direction: isSelf ? "self" : "received",
          });
        }
      }
    });

    const sorted = Array.from(freq.values()).sort((a, b) => b.count - a.count).slice(0, topLimit);
    return { folder, scanned: page.length, senders: sorted };
  }

  private async resolveThreadUids(
    messageId: string,
    acrossFolders = true,
    deadline = Infinity,
    searchErrors: string[] = [],
    results: ThreadMatch[] = [],
    pending: string[] = [],
    // Given for a destructive action only: every folder is then asked who else carries this Message-ID.
    owners?: ThreadOwner[],
  ): Promise<ThreadMatch[]> {
    messageId = validateThreadMessageId(messageId);

    // Finish the read phase before acting on matches from reachable folders.
    const everywhere = acrossFolders || owners ? await this.resolveThreadFolderPaths() : [];
    let foldersToSearch: string[];
    if (acrossFolders) {
      foldersToSearch = everywhere;
    } else {
      const allFolders = await this.getFolders();
      foldersToSearch = allFolders
        .filter((entry) => entry.specialUse === "\\Sent" || entry.path === "INBOX")
        .map((entry) => entry.path);
    }
    const inScope = new Set(foldersToSearch);
    const searched = [...foldersToSearch, ...everywhere.filter((folder) => !inScope.has(folder))];

    pending.push(...searched);
    for (const folder of searched) {
      if (Date.now() >= deadline) break;
      try {
        let folderUidValidity: string | undefined;
        const [byMsgId, byRefs] = await this.withMailbox(folder, true, async (client) => {
          folderUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
          const own = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
          if (Date.now() >= deadline) throw new Error(THREAD_SCAN_TIMEOUT);
          const refs = inScope.has(folder) ? await client.search({ header: { "References": messageId } }, { uid: true }) : [];
          if (!own || !refs) throw new Error("Search failed");
          if (owners && own.length) {
            // Listed before they are read, so a carrier that could not be read is not taken for one that agrees.
            const here = new Map<number, ThreadOwner>(own.map((uid) => [uid, { folder, uid }]));
            owners.push(...here.values());
            // Read here, so a scan that runs out of time later has what it needs to compare them. A read that fails
            // leaves the carrier unread, which only matters when there is more than one.
            try {
              if (Date.now() < deadline) {
                for await (const message of client.fetch(own.join(","), { uid: true, envelope: true }, { uid: true })) {
                  const owner = here.get(message.uid);
                  if (owner && message.envelope) owner.message = threadIdentity(message.envelope);
                }
              }
            } catch {
              // Unread.
            }
          }
          return [inScope.has(folder) ? own : [], refs];
        });
        const seen = new Set<number>();
        for (const uid of [...byMsgId, ...byRefs]) {
          if (!seen.has(uid)) {
            seen.add(uid);
            // uidValidity is each match's own captured generation, from the
            // withMailbox call above that resolved it — not a single
            // folder-level value shared across the whole batch the way the
            // bulk_* operations use one. Thread messages are resolved
            // per-folder here, so each match's mutation (moveThread/
            // deleteThread/flagThread) re-checks against exactly the
            // generation this match itself was found under.
            results.push({ folder, uid, emailId: createEmailId(folder, uid, folderUidValidity), uidValidity: folderUidValidity });
          }
        }
      } catch (error) {
        // Cut off by the time limit: it stays in `pending` and is named with the rest.
        if (Date.now() >= deadline) break;
        searchErrors.push(`Incomplete thread search in ${folder}: ${error instanceof Error ? error.message : String(error)}`);
      }
      pending.shift();
    }

    return results;
  }

  private async scanThread(messageId: string, acrossFolders: boolean, destructive: boolean) {
    const start = Date.now();
    const deadline = start + THREAD_SCAN_BUDGET_MS;
    const writeDeadline = start + THREAD_WRITE_DEADLINE_MS;
    const searchErrors: string[] = [];
    const report: ThreadReport = {};
    const found: ThreadMatch[] = [];
    const pending: string[] = [];
    const owners: ThreadOwner[] | undefined = destructive ? [] : undefined;
    const scan = this.resolveThreadUids(messageId, acrossFolders, deadline, searchErrors, found, pending, owners);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let completed: ThreadMatch[] | undefined;
    try {
      completed = await Promise.race([
        scan,
        new Promise<undefined>((done) => {
          timer = setTimeout(() => done(undefined), THREAD_SCAN_BUDGET_MS);
        }),
      ]);
      if (!completed) {
        // Closed, not logged out: a logout waits behind the search still running and would use up the time for writes.
        this.client?.close?.();
        this.client = undefined;
        scan.catch(() => {});
      }
    } catch (error) {
      if (error instanceof InvalidArgumentError) throw error;
      searchErrors.unshift(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
    // Anyone can send a mail carrying another message's Message-ID: deleting by it would take the real conversation along.
    const carriers = [...(owners ?? [])];
    const where = `${carriers.slice(0, 10).map((owner) => `${owner.folder} uid ${owner.uid}`).join(", ")}${carriers.length > 10 ? ", ..." : ""}`;
    const different = new Set(carriers.flatMap((owner) => owner.message ?? [])).size;
    if (different > 1) {
      throw new Error(`Nothing was changed: ${different} different messages carry the Message-ID ${messageId} (${where}), so the thread cannot be told apart from another one. Act on the messages one at a time, by their ids.`);
    }
    const unread = carriers.length > 1 && carriers.some((owner) => owner.message === undefined);
    // A copy: a search still running after a timeout must not add to what is acted on.
    const matches = unread ? [] : [...(completed ?? found)];
    if (!completed || pending.length) {
      const names = pending.length ? ` ${pending.length} folder(s) were not searched: ${pending.slice(0, 5).join(", ")}${pending.length > 5 ? ", ..." : ""}` : "";
      if (pending.length || !searchErrors.length) searchErrors.unshift(`${THREAD_SCAN_TIMEOUT}${names}`);
    }
    if (unread) searchErrors.unshift(`Nothing was changed: the messages carrying this Message-ID (${where}) could not all be read and compared.`);
    if (searchErrors.length) {
      report.incomplete = true;
      report.searchErrors = searchErrors.slice(0, 10);
    }
    return { matches, report, writeDeadline };
  }

  async moveThread(input: {
    messageId: string;
    destination: string;
    acrossFolders?: boolean;
    dryRun?: boolean;
    maxBatchSize?: number;
  }): Promise<ThreadReport & { messageId: string; destination: string; moved: number; notMoved: number; dryRun: boolean; errors?: string[]; alreadyInTarget?: number; note?: string }> {
    // An unreadable folder list leaves the role unknown, which counts as destructive.
    const discards = (await this.isTrashFolder(input.destination)) !== false || (await this.isSpamFolder(input.destination)) !== false;
    const { matches, report, writeDeadline } = await this.scanThread(input.messageId, input.acrossFolders ?? false, discards);

    if (input.dryRun) {
      return { ...report, messageId: input.messageId, destination: input.destination, moved: matches.length, notMoved: 0, dryRun: true };
    }
    assertThreadBatchSize(matches.length, input.maxBatchSize);

    let unmapped = 0;
    let moved = 0;
    let notMoved = 0;
    const errors: string[] = [];
    let alreadyInTarget = 0;

    const moveAll = async (guard: MoveGuard) => {
    for (const { folder, uid, emailId, uidValidity } of matches) {
      try {
        checkThreadDeadline(writeDeadline);
        let left = false;
        await this.withTimeout(
          () => this.withMailbox(folder, false, async (client) => {
            // Re-verify the generation this match was resolved under
            // (resolveThreadUids's own captured uidValidity for this
            // specific folder/uid, not a single shared folder-level value —
            // see resolveThreadUids's comment), inside the same lock the
            // actual move runs under. Same class of bug fixed in
            // bulkDelete/bulkMove for the batch case.
            checkThreadDeadline(writeDeadline);
            this.assertMailboxUidValidity(client, uidValidity);
            const { skipped, refused, moved: result } = await this.moveGuarded(client, folder, [uid], guard);
            const reason = refused.get(uid);
            if (reason) throw new Error(reason);
            if (skipped.has(uid)) {
              left = true;
              return;
            }
            if (!result) throw new Error(`Server did not move uid ${uid}`);
            if (!result.uidMap?.has(uid)) unmapped++;
          }),
          threadWriteTimeout(writeDeadline),
          `Timed out moving uid ${uid} for thread ${input.messageId} The outcome is unknown: the server may have completed the move, so check the folders before retrying.`,
        );
        if (left) {
          alreadyInTarget++;
          continue;
        }
        this.messageCache.delete(emailId);
        moved++;
      } catch (error) {
        notMoved++;
        errors.push(describeThreadFailure(folder, uid, error));
      }
    }
    };
    if (matches.length) await this.withMoveGuard(input.destination, moveAll, threadWriteTimeout(writeDeadline));

    if (moved > 0) {
      // A move changes the message count of both the source and target
      // folder — see the markEmailRead comment (near moveEmail) for the
      // same previously-missing invalidation on the single-email path.
      this.folderCache = undefined;
    }
    this.lastSyncAt = new Date().toISOString();
    return { ...report, messageId: input.messageId, destination: input.destination, moved, notMoved, dryRun: false, ...threadMoveNotes(unmapped, alreadyInTarget, input.destination), ...(errors.length > 0 ? { errors: errors.slice(0, 10) } : {}) };
  }

  async deleteThread(input: {
    messageId: string;
    permanent?: boolean;
    acrossFolders?: boolean;
    dryRun?: boolean;
    maxBatchSize?: number;
  }): Promise<ThreadReport & { messageId: string; deleted: number; notDeleted: number; dryRun: boolean; errors?: string[]; alreadyInTarget?: number; note?: string }> {
    const { matches, report, writeDeadline } = await this.scanThread(input.messageId, input.acrossFolders ?? false, true);

    if (input.dryRun) {
      return { ...report, messageId: input.messageId, deleted: matches.length, notDeleted: 0, dryRun: true };
    }
    assertThreadBatchSize(matches.length, input.maxBatchSize);

    if (matches.length === 0 && report.incomplete) {
      return { ...report, messageId: input.messageId, deleted: 0, notDeleted: 0, dryRun: false };
    }

    // No .catch() here — a Trash-resolution failure must propagate as a
    // hard error rather than silently falling into the permanent-delete
    // branch below when the caller explicitly asked for permanent:false.
    // Matches bulkDelete's (correct) handling of the identical situation;
    // this method previously swallowed the rejection and permanent-deleted
    // instead, contradicting its own documented "false moves to Trash".
    const trashFolder = input.permanent
      ? undefined
      : await this.resolveSpecialFolder("\\Trash", ["Trash", "INBOX.Trash"]);

    let unmapped = 0;
    let deleted = 0;
    const deleteErrors: string[] = [];
    let alreadyInTarget = 0;

    const deleteAll = async (guard?: MoveGuard) => {
    for (const { folder, uid, emailId, uidValidity } of matches) {
      try {
        checkThreadDeadline(writeDeadline);
        let left = false;
        // Re-verify the generation this match was resolved under — see
        // moveThread's identical check for the full rationale.
        const action = () => !guard
          ? this.withMailbox(folder, false, async (client) => {
              checkThreadDeadline(writeDeadline);
              this.assertMailboxUidValidity(client, uidValidity);
              this.assertStillWanted();
              if (await this.deleteUids(client, [uid]) === false) throw new Error(`Server did not delete uid ${uid}`);
            })
          : this.withMailbox(folder, false, async (client) => {
              checkThreadDeadline(writeDeadline);
              this.assertMailboxUidValidity(client, uidValidity);
              const { skipped, refused, moved: result } = await this.moveGuarded(client, folder, [uid], guard);
              const reason = refused.get(uid);
              if (reason) throw new Error(reason);
              if (skipped.has(uid)) {
                left = true;
                return;
              }
              if (!result) throw new Error(`Server did not move uid ${uid}`);
              if (!result.uidMap?.has(uid)) unmapped++;
            });
        await this.withTimeout(
          action,
          threadWriteTimeout(writeDeadline),
          `Timed out deleting uid ${uid} for thread ${input.messageId}`,
        );
        if (left) {
          alreadyInTarget++;
          continue;
        }
        this.messageCache.delete(emailId);
        deleted++;
      } catch (error) {
        deleteErrors.push(describeThreadFailure(folder, uid, error));
      }
    }
    };
    if (!trashFolder) await deleteAll();
    else if (matches.length) await this.withMoveGuard(trashFolder, deleteAll, threadWriteTimeout(writeDeadline));

    if (deleted > 0) {
      // Deletion changes the folder's message count — see the
      // markEmailRead comment (near moveEmail) for the same
      // previously-missing invalidation on the single-email path.
      this.folderCache = undefined;
    }
    this.lastSyncAt = new Date().toISOString();
    return { ...report, messageId: input.messageId, deleted, notDeleted: deleteErrors.length, dryRun: false, ...threadMoveNotes(unmapped, alreadyInTarget, trashFolder), ...(deleteErrors.length > 0 ? { errors: deleteErrors.slice(0, 10) } : {}) };
  }

  async flagThread(input: {
    messageId: string;
    flagsToAdd?: string[];
    flagsToRemove?: string[];
    acrossFolders?: boolean;
    dryRun?: boolean;
    maxBatchSize?: number;
  }): Promise<ThreadReport & { messageId: string; affected: number; notAffected: number; notApplied: string[]; dryRun: boolean; errors?: string[] }> {
    const marksDeleted = (input.flagsToAdd ?? []).some((flag) => flag.toLowerCase() === "\\deleted");
    const { matches, report, writeDeadline } = await this.scanThread(input.messageId, input.acrossFolders ?? false, marksDeleted);

    if (input.dryRun) {
      return { ...report, messageId: input.messageId, affected: matches.length, notAffected: 0, notApplied: [], dryRun: true };
    }
    assertThreadBatchSize(matches.length, input.maxBatchSize);

    const flagsToAdd = input.flagsToAdd ?? [];
    const flagsToRemove = input.flagsToRemove ?? [];
    let affected = 0;
    const flagErrors: string[] = [];
    const allNotApplied: string[] = [];

    for (const { folder, uid, uidValidity } of matches) {
      try {
        checkThreadDeadline(writeDeadline);
        await this.withTimeout(
          () => this.withMailbox(folder, false, async (client) => {
            // Re-verify the generation this match was resolved under — see
            // moveThread's identical check for the full rationale.
            checkThreadDeadline(writeDeadline);
            this.assertMailboxUidValidity(client, uidValidity);
            if (flagsToAdd.length > 0) {
              await client.messageFlagsAdd(String(uid), flagsToAdd, { uid: true });
            }
            if (flagsToRemove.length > 0) {
              checkThreadDeadline(writeDeadline);
              await client.messageFlagsRemove(String(uid), flagsToRemove, { uid: true });
            }
            const notAppliedAdds = flagsToAdd.length > 0
              ? await this.verifyFlags(client, uid, flagsToAdd, true)
              : [];
            const notAppliedRemoves = flagsToRemove.length > 0
              ? await this.verifyFlags(client, uid, flagsToRemove, false)
              : [];
            allNotApplied.push(...notAppliedAdds, ...notAppliedRemoves);
          }),
          threadWriteTimeout(writeDeadline),
          `Timed out flagging uid ${uid} for thread ${input.messageId}`,
        );
        affected++;
      } catch (error) {
        flagErrors.push(describeThreadFailure(folder, uid, error));
      }
    }

    if (affected > 0 && [...flagsToAdd, ...flagsToRemove].some((flag) => flag.toLowerCase() === "\\seen")) {
      // \Seen changes the folder's unseen count — see the markEmailRead
      // comment (near moveEmail) for the same previously-missing
      // invalidation on the single-email path.
      this.folderCache = undefined;
    }
    return { ...report, messageId: input.messageId, affected, notAffected: flagErrors.length, notApplied: [...new Set(allNotApplied)], dryRun: false, ...(flagErrors.length > 0 ? { errors: flagErrors.slice(0, 10) } : {}) };
  }

  async syncEmails(input: SyncEmailsInput = {}): Promise<{
    syncedAt: string;
    full: boolean;
    folders: Array<MailboxSyncCheckpoint>;
    cachedMessages: number;
  }> {
    const snapshot = await this.collectEmailsForIndex(input);
    return {
      syncedAt: snapshot.syncedAt,
      full: snapshot.full,
      folders: snapshot.folderStats,
      cachedMessages: this.messageCache.size,
    };
  }

  async collectEmailsForIndex(input: SyncEmailsInput = {}): Promise<{
    syncedAt: string;
    full: boolean;
    folders: FolderInfo[];
    folderStats: Array<MailboxSyncCheckpoint>;
    emails: EmailSummary[];
    complete: boolean;
    remainingFolders: string[];
    failedFolders: Array<{ folder: string; error: string }>;
    skippedFolders: string[];
  }> {
    let folders = await this.resolveFolders(input.folder);
    // A list such as "INBOX,Sent" is shared by every account, but folder names differ between them: a folder
    // an account lacks is skipped (and reported), not a failure of the whole sync. A single named folder
    // that is missing is still an error.
    const skippedFolders: string[] = [];
    if (input.folder?.trim() && folders.length > 1) {
      const existing = new Set((await this.getFolderStructure()).map((entry) => entry.path));
      for (const folder of folders) if (!existing.has(folder)) skippedFolders.push(folder);
      folders = folders.filter((folder) => existing.has(folder));
      if (folders.length === 0) throw new Error(`None of the folders exist: ${skippedFolders.join(", ")}`);
    }
    if ((!input.folder?.trim() || input.deadlineAt !== undefined) && input.checkpoints) {
      // All folders, or a list under a time budget: visit never-synced / least-recently-synced
      // folders first so a follow-up call after a deadline continues where the last one
      // stopped instead of re-syncing the same leading folders forever.
      const checkpoints = input.checkpoints;
      const lastSync = (folder: string) => Date.parse(checkpoints[folder]?.lastSyncAt ?? "") || 0;
      folders = [...folders].sort((a, b) => lastSync(a) - lastSync(b));
    }
    const full = Boolean(input.full);
    const limit = normalizeLimit(input.limitPerFolder, full ? 250 : 50, 1, 500);
    const includeAttachmentText = input.includeAttachmentText !== false;
    const folderStats: Array<MailboxSyncCheckpoint> = [];
    const emails: EmailSummary[] = [];
    const remainingFolders: string[] = [];
    const failedFolders: Array<{ folder: string; error: string }> = [];
    const syncedAt = new Date().toISOString();

    for (const folder of folders) {
      // At least one folder always runs, so a call can never return having made no progress.
      if (input.deadlineAt !== undefined && folderStats.length > 0 && Date.now() >= input.deadlineAt) {
        remainingFolders.push(folder);
        continue;
      }
      let batch;
      try {
        batch = await this.collectFolderForIndex(folder, {
          full,
          limit,
          includeAttachmentText,
          checkpoint: input.checkpoints?.[folder],
          syncedAt,
        });
      } catch (error) {
        // One unreadable folder must not block every folder behind it (it would stay first in
        // the least-recently-synced order forever). But a dead connection or bad credentials
        // fails every folder alike, and an explicitly requested single folder is the caller's
        // to hear about — those still throw.
        if (input.folder?.trim() || isLikelyAuthenticationError(error) || isLikelyConnectionError(error)) throw error;
        failedFolders.push({ folder, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      folderStats.push(batch.checkpoint);
      if (input.onFolderCollected) {
        await input.onFolderCollected({ folder, checkpoint: batch.checkpoint, emails: batch.emails });
      } else {
        emails.push(...batch.emails);
      }
    }

    this.lastSyncAt = syncedAt;
    return {
      syncedAt,
      full,
      folders: await this.getFolders(true),
      folderStats,
      emails,
      complete: remainingFolders.length === 0 && failedFolders.length === 0,
      remainingFolders,
      failedFolders,
      skippedFolders,
    };
  }

  private async collectFolderForIndex(
    folder: string,
    input: {
      full: boolean;
      limit: number;
      includeAttachmentText: boolean;
      checkpoint?: MailboxSyncCheckpoint;
      syncedAt: string;
    },
  ): Promise<{
    checkpoint: MailboxSyncCheckpoint;
    emails: EmailSummary[];
  }> {
    return this.withMailbox(folder, true, async (client) => {
      const readAt = Date.now();
      const mailbox = client.mailbox || undefined;
      // The selected mailbox keeps the UIDNEXT of its SELECT (EXISTS announces new mail without one), so ask.
      const status = (await client.status(folder, { messages: true, uidNext: true })) || undefined;
      const uidNext = status?.uidNext ?? mailbox?.uidNext;
      const uidValidity = mailbox?.uidValidity?.toString();
      const exists = status?.messages ?? mailbox?.exists ?? 0;
      const flagSweep = await this.maybeSweepFlags(client, folder, exists);
      const plan = planFolderSync({
        folder,
        exists,
        uidNext,
        uidValidity,
        full: input.full,
        limit: input.limit,
        checkpoint: input.checkpoint,
      });

      if (!plan.startUid || !plan.endUid || plan.endUid < plan.startUid) {
        const result = {
          checkpoint: {
            folder,
            uidValidity,
            uidNext,
            highestUid: plan.highestKnownUid,
            lastSyncAt: input.syncedAt,
            lastFullSyncAt: nextLastFullSyncAt(plan, input.checkpoint?.lastFullSyncAt, input.syncedAt),
            strategy: plan.strategy,
            changed: plan.changed,
            fetched: 0,
            total: exists,
            backfilledToUid: plan.backfilledToUid,
            folderObservedEmpty: plan.folderObservedEmpty,
            incrementalResumeUid: plan.incrementalResumeUid,
          },
          emails: [],
        };
        attachFlagSweep(result.checkpoint, flagSweep, readAt);
        return result;
      }

      // On an unchanged incremental window (nothing new, checkpoint still matches),
      // the overlap range only needs a flags refresh — IMAP content for a given UID
      // never changes, so re-fetching source and re-parsing preview/attachmentText
      // on every idle sync tick is pure waste. recordSnapshot's upsert preserves the
      // existing preview/attachment_text via COALESCE when they come back unset here.
      const needsFullDetail = plan.strategy !== "incremental_window";
      const fetchQuery = needsFullDetail ? FETCH_INDEX_DETAIL_QUERY : FETCH_INDEX_QUERY;

      const indexDocuments = input.includeAttachmentText && this.config.runtime?.indexAttachments === true;
      const emails: EmailSummary[] = [];
      for await (const message of client.fetch(`${plan.startUid}:${plan.endUid}`, fetchQuery, { uid: true })) {
        const summary = this.toSummary(folder, message, uidValidity);
        let enriched = summary;
        let indexText: string | undefined;
        const parsed = message.source ? await this.parseOrSkip(message.source, summary.id) : undefined;
        if (parsed) {
          enriched = this.enrichSummaryFromParsed(summary, parsed, input.includeAttachmentText);
          indexText = this.indexBodyText(parsed);
          const documentText = indexDocuments ? await this.extractDocumentSearchText(parsed) : undefined;
          if (documentText) {
            enriched = { ...enriched, attachmentText: enriched.attachmentText ? `${enriched.attachmentText}\n\n${documentText}` : documentText };
          }
        }
        // The longer text goes to the index only; the copy kept in the message cache stays as it was.
        emails.push(indexText ? { ...enriched, indexText } : enriched);
        this.messageCache.set(enriched.id, enriched);
        this.capMessageCache();
      }

      // A backfill-continuation window's endUid is an older UID than the
      // mailbox's true current top (highestKnownUid) — only move highestUid
      // to that top when this window reaches it (not to the newest fetched
      // UID, which is lower after an expunge and would cause an empty pass);
      // otherwise keep the existing checkpoint's highestUid
      // unchanged; using this batch's (much lower) fetched UIDs here would
      // silently roll the incremental-sync high-water-mark backward and
      // make every subsequent incremental sync think a huge amount of
      // "new" mail exists again. The same reasoning applies to a bounded
      // incremental catch-up window (large gap since the last checkpoint):
      // its endUid is also below highestKnownUid until the last batch closes
      // the gap.
      const reachesTop = plan.endUid === plan.highestKnownUid;
      const highestUid = reachesTop ? plan.highestKnownUid : (input.checkpoint?.highestUid ?? plan.highestKnownUid);
      const done = {
        checkpoint: {
          folder,
          uidValidity,
          uidNext,
          highestUid,
          lastSyncAt: input.syncedAt,
          lastFullSyncAt: nextLastFullSyncAt(plan, input.checkpoint?.lastFullSyncAt, input.syncedAt),
          strategy: plan.strategy,
          changed: plan.changed,
          fetched: emails.length,
          total: exists,
          rangeStartUid: plan.startUid,
          rangeEndUid: plan.endUid,
          backfilledToUid: plan.backfilledToUid,
          incrementalResumeUid: plan.incrementalResumeUid,
        },
        emails,
      };
      attachFlagSweep(done.checkpoint, flagSweep, readAt);
      return done;
    });
  }

  // An incremental pass only refreshes flags for its overlap window (the newest ~50 UIDs), so mail read
  // elsewhere long ago stayed "unread" in the index and mail deleted on the server never left it. A flags-only
  // FETCH of the whole folder (no envelope, no body) is cheap enough to repeat every few minutes for folders of
  // a normal size; very large folders are left to the history walk of full syncs.
  private readonly lastFlagSweepAt = new Map<string, number>();

  private async maybeSweepFlags(
    client: ImapFlow,
    folder: string,
    exists: number,
  ): Promise<{ present: number[]; unseen: number[]; flagged: number[] } | undefined> {
    if (exists === 0 || exists > FLAG_SWEEP_MAX_MESSAGES) return undefined;
    const now = Date.now();
    if (now - (this.lastFlagSweepAt.get(folder) ?? 0) < FLAG_SWEEP_INTERVAL_MS) return undefined;
    const present: number[] = [];
    const unseen: number[] = [];
    const flagged: number[] = [];
    try {
      for await (const message of client.fetch("1:*", { uid: true, flags: true }, { uid: true })) {
        present.push(message.uid);
        const flags = message.flags ?? new Set<string>();
        if (!flags.has("\\Seen")) unseen.push(message.uid);
        if (flags.has("\\Flagged")) flagged.push(message.uid);
      }
    } catch (error) {
      // A failed sweep must not fail the sync; a partial one would look like mass deletion, so it is dropped.
      this.log.warn("Flag sweep failed", "SimpleIMAPService", { folder, error });
      return undefined;
    }
    this.lastFlagSweepAt.set(folder, now);
    return present.length > 0 ? { present, unseen, flagged } : undefined;
  }

  async resolveArchiveFolder(): Promise<string> {
    return this.resolveSpecialFolder("\\Archive", ["Archive", "All Mail"]);
  }

  async archiveEmail(emailId: string, uidValidity?: string): ReturnType<SimpleIMAPService["moveEmail"]> {
    const targetFolder = await this.resolveArchiveFolder();
    return this.moveEmail(emailId, targetFolder, uidValidity);
  }

  async trashEmail(emailId: string, uidValidity?: string): ReturnType<SimpleIMAPService["moveEmail"]> {
    const targetFolder = await this.resolveSpecialFolder("\\Trash", ["Trash"]);
    return this.moveEmail(emailId, targetFolder, uidValidity);
  }

  async restoreEmail(
    emailId: string,
    targetFolder?: string,
    uidValidity?: string,
  ): ReturnType<SimpleIMAPService["moveEmail"]> {
    const destination =
      targetFolder?.trim() || (await this.resolveSpecialFolder("\\Inbox", ["INBOX"]));
    return this.moveEmail(emailId, destination, uidValidity);
  }

  async getAnalyticsSample(days = 30, limitPerFolder = 100): Promise<EmailSummary[]> {
    const dateFrom = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const folders = await this.resolveFolders();
    const emails: EmailSummary[] = [];

    for (const folder of folders) {
      const result = await this.searchEmails({
        folder,
        dateFrom,
        limit: limitPerFolder,
      });
      emails.push(...result.emails);
    }

    return sortEmailsByNewest(dedupeEmails(emails));
  }

  clearCache(): { clearedMessages: number; clearedFolders: boolean } {
    const clearedMessages = this.messageCache.size;
    const clearedFolders = Boolean(this.folderCache);
    this.messageCache.clear();
    this.heldCache.clear();
    this.folderCache = undefined;
    this.folderStructureCache = undefined;
    this.lastSyncAt = undefined;

    return { clearedMessages, clearedFolders };
  }

  async listRemoteDrafts(limit = 50, offset = 0): Promise<{
    folder: string;
    total: number;
    limit: number;
    offset: number;
    emails: EmailSummary[];
  }> {
    const folder = await this.resolveSpecialFolder("\\Drafts", ["Drafts"]);
    return this.getEmails({ folder, limit, offset });
  }

  async upsertRemoteDraft(input: {
    raw: Buffer;
    messageId: string;
    existingEmailId?: string;
  }): Promise<RemoteDraftRef> {
    const folder = await this.resolveSpecialFolder("\\Drafts", ["Drafts"]);

    const client = await this.ensureConnected();
    const appended = await client.append(folder, input.raw, ["\\Draft"], new Date());
    if (!appended) {
      throw new Error("Server did not append the draft message");
    }

    let uid = appended.uid;
    if (!uid) {
      uid = await this.findUidByHeader(folder, "message-id", input.messageId);
    }

    // STATUS works against a mailbox that isn't currently SELECTed (same
    // reasoning as getMailboxUidValidity/getFolderStats) — append() above
    // doesn't guarantee `folder` is selected on this client, so this can't
    // just read client.mailbox.uidValidity the way a withMailbox callback
    // would. Best-effort: a failure here shouldn't fail an otherwise-
    // successful append, it just means the returned emailId falls back to
    // the no-uidValidity format, same as it always did before this field
    // existed.
    const uidValidity = appended.uidValidity?.toString() ?? (uid ? await this.getMailboxUidValidity(folder).catch(() => undefined) : undefined);

    this.folderCache = undefined;
    this.lastSyncAt = new Date().toISOString();

    // Build the result BEFORE attempting to clean up the superseded old
    // draft below. Previously the delete ran first and, if it threw, this
    // whole method threw with it — losing the new draft's id even though
    // the append had already succeeded. Found live: a delete on the old
    // draft failing right after a successful append meant
    // syncDraftToRemote's catch block recorded a sync *error* with no
    // emailId at all, leaving the local draft record pointed at the old
    // (soon-to-be-orphaned) draft while a second, untracked draft now also
    // existed on the server with no way to reconcile them. Returning the
    // new draft's identity regardless of whether cleanup succeeded lets the
    // caller update its record to point at the new draft either way.
    const result: RemoteDraftRef = {
      folder,
      uid,
      emailId: uid ? createEmailId(folder, uid, uidValidity) : undefined,
      messageId: input.messageId,
      syncedAt: this.lastSyncAt,
    };

    if (input.existingEmailId) {
      try {
        await this.deleteEmail(input.existingEmailId);
      } catch (error) {
        this.log.warn(
          "Failed to delete superseded remote draft after upsert; new draft was still appended and is reported",
          "IMAPService",
          { existingEmailId: input.existingEmailId, newEmailId: result.emailId, error },
        );
        result.staleDraftCleanupError = error instanceof Error ? error.message : String(error);
      }
    }

    return result;
  }

  async deleteRemoteDraft(emailId: string): Promise<{
    emailId: string;
    folder: string;
    uid: number;
    deleted: true;
  }> {
    return this.deleteEmail(emailId);
  }

  private async ensureConnected(): Promise<ImapFlow> {
    if (!this.client?.usable) {
      await this.connect();
    }

    if (!this.client) {
      throw new Error("Failed to initialize IMAP client");
    }

    return this.client;
  }

  private async withMailbox<T>(
    folder: string,
    readOnly: boolean,
    action: (client: ImapFlow) => Promise<T>,
  ): Promise<T> {
    await this._throttle(this.opDelayMs);
    let client = await this.ensureConnected();
    // Announce that we are waiting so the IDLE watcher yields the lock instead of
    // holding it for its whole idle period (see IDLE_YIELD_* above).
    this._pendingMailboxOps += 1;
    let lock;
    try {
      try {
        this.markCallScopes(client);
        lock = await client.getMailboxLock(folder, { readOnly });
      } catch (error) {
        // Bridge closes a connection whose selected folder another client deletes, and the client only finds out
        // when the next command fails with NoConnection. Nothing has been sent yet, so open a new connection and
        // take the lock once more instead of failing this call and succeeding on the one after.
        if ((error as { code?: string } | undefined)?.code !== "NoConnection") throw error;
        await this.dropClient(client);
        client = await this.ensureConnected();
        this.markCallScopes(client);
        lock = await client.getMailboxLock(folder, { readOnly });
      }
    } catch (error) {
      this.markCallScopes(undefined);
      throw error;
    } finally {
      this._pendingMailboxOps -= 1;
    }

    this.lockedClients.add(client);
    this.markCallScopes(client, true);
    const stopWatching = this.dropWhenSilent(client);
    const recordedBefore = this.changesRecorded;
    try {
      // A call that gave up while waiting for its turn must not be carried out now.
      this.assertStillWanted();
      return await action(client);
    } finally {
      stopWatching();
      this.markCallScopes(undefined);
      this.lockedClients.delete(client);
      lock.release();
      // So that whoever reads the index next sees what this call changed. A busy index must not fail the call, though.
      if (this.changesRecorded !== recordedBefore) await Promise.race([this.changesRecorded, delay(INDEX_WAIT_MS, undefined, { ref: false })]);
    }
  }

  // Closes a lock holder's connection once nothing has gone over it for holderSilenceMs. Closed outright: a LOGOUT
  // would queue behind the command that is not being answered.
  private dropWhenSilent(client: ImapFlow): () => void {
    if (typeof client.stats !== "function") return () => {};
    const traffic = () => {
      const { sent, received } = client.stats();
      return sent + received;
    };
    let last = traffic();
    let heardAt = Date.now();
    const timer = setInterval(() => {
      const now = traffic();
      if (now !== last) {
        last = now;
        heardAt = Date.now();
        return;
      }
      if (Date.now() - heardAt < this.holderSilenceMs) return;
      clearInterval(timer);
      this.log.warn("IMAP server stopped answering; closing the connection", "IMAPService");
      if (this.client === client) this.client = undefined;
      client.close();
    }, Math.min(5_000, this.holderSilenceMs / 4));
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private markCallScopes(client: ImapFlow | undefined, holding = false): void {
    for (let scope = this.callScope.getStore(); scope; scope = scope.outer) {
      scope.client = client;
      scope.holding = holding;
    }
  }

  /** UIDs matching `query`, cut to the exact date range of `input` by each message's own time. */
  private async searchUids(client: ImapFlow, query: SearchObject, input: SearchEmailsInput): Promise<number[]> {
    const found = await client.search(query, { uid: true });
    const uids = Array.isArray(found) ? found : [];
    const range = parseDateRange(input.dateFrom, input.dateTo);
    if ((!range.from && !range.until) || uids.length === 0) return uids;
    const inside = new Set<number>();
    for await (const message of client.fetch(uids, { uid: true, internalDate: true }, { uid: true })) {
      if (isInRange(message.internalDate, range)) inside.add(message.uid);
    }
    return uids.filter((uid) => inside.has(uid));
  }

  private buildSearchQuery(input: SearchEmailsInput): SearchObject {
    const query: SearchObject = {};

    if (input.query) {
      query.text = input.query;
    }
    if (input.from) {
      query.from = input.from;
    }
    if (input.to) {
      query.to = input.to;
    }
    if (input.cc) {
      query.cc = input.cc;
    }
    if (input.bcc) {
      query.bcc = input.bcc;
    }
    if (input.subject) {
      query.subject = input.subject;
    }
    if (typeof input.isRead === "boolean") {
      query.seen = input.isRead;
    }
    if (typeof input.isStarred === "boolean") {
      query.flagged = input.isStarred;
    }

    // IMAP SEARCH compares whole days, in a zone the server picks: ask a day wide on each side, and let searchUids
    // apply the exact bounds. Both values are midnight UTC, so imapflow sends the days as they are.
    const range = parseDateRange(input.dateFrom, input.dateTo);
    if (range.from) {
      query.since = new Date(addDays(localDay(range.from, "UTC"), -1));
    }
    if (range.until) {
      query.before = new Date(addDays(localDay(range.until, "UTC"), 2));
    }

    // typeof checks, not truthy checks: sizeSmaller:0 is a legitimate,
    // meaningful value ("smaller than 0 bytes" — logically always zero
    // results) that a truthy check silently dropped, turning it into "no
    // size filter at all" and returning every message instead. Found live:
    // count_messages with sizeSmaller:0 returned the full unfiltered count.
    if (typeof input.sizeLarger === "number") {
      query.larger = input.sizeLarger;
    }
    if (typeof input.sizeSmaller === "number") {
      query.smaller = input.sizeSmaller;
    }
    if (input.listId || input.messageId) {
      const headers: Record<string, string> = { ...(query.header as Record<string, string> | undefined) };
      if (input.listId) headers["List-ID"] = input.listId;
      if (input.messageId) headers["Message-ID"] = input.messageId;
      query.header = headers;
    }

    if (Object.keys(query).length === 0) {
      query.all = true;
    }

    return query;
  }

  private async resolveSelectableFolderPaths(maxFolders?: number): Promise<string[]> {
    const folders = await this.getFolderStructure();
    return folders
      .filter((entry) => !Array.from(entry.flags ?? []).some((flag) => {
        const normalized = flag.replace(/^\\/, "").toLowerCase();
        return normalized === "noselect";
      }))
      .map((entry) => entry.path)
      .slice(0, maxFolders);
  }

  // The views are skipped (see isVirtualMailView): they are the largest folders, and the real copy is enough.
  private async resolveThreadFolderPaths(): Promise<string[]> {
    const selectable = new Set(await this.resolveSelectableFolderPaths());
    const entries = (await this.getFolderStructure()).filter(
      (entry) => selectable.has(entry.path) && !isVirtualMailView(entry),
    );
    const rank = (entry: { path: string; specialUse?: string }) => {
      const role = entry.path === "INBOX" ? "\\Inbox" : entry.specialUse;
      const at = THREAD_FIRST_ROLES.indexOf(role ?? "");
      return at === -1 ? THREAD_FIRST_ROLES.length : at;
    };
    return entries.sort((a, b) => rank(a) - rank(b)).map((entry) => entry.path);
  }

  private async resolveFolders(folder?: string): Promise<string[]> {
    if (folder?.trim()) {
      // Comma-separated list of folder paths, same convention as batch_email_action's
      // emailIds — lets a single sync/search call scope to e.g. "INBOX,Sent" instead
      // of only ever a single folder or every folder. This is ambiguous for a folder that
      // legitimately has a comma in its own name (Proton allows arbitrary custom label
      // names, e.g. "Client A, Inc."), which used to always split into two bogus lookups.
      // Only pay for the extra getFolders() round-trip when the input actually contains a
      // comma; if the whole, unsplit string names a real existing folder, prefer that single
      // exact match over guessing it's a list.
      const trimmedInput = folder.trim();
      if (trimmedInput.includes(",")) {
        const existingFolders = await this.getFolderStructure();
        if (existingFolders.some((entry) => entry.path === trimmedInput)) {
          return [trimmedInput];
        }
      }
      return folder
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    }

    const folders = await this.getFolderStructure();
    return folders
      .filter((entry) => !entry.flags.includes("\\Noselect"))
      .map((entry) => entry.path);
  }

  // Which folders a search covers. An explicit `folder` is honored as-is. With none given,
  // every REAL folder is searched, but not the All Mail / Labels/* / Starred views (see
  // isVirtualMailView) — unless the query itself is about labels or mailbox roles, which
  // are only answerable from those views (`label` matches a Labels/<name> folder).
  // Folders that ARE the requested label; [] when the server is Proton Bridge and none is;
  // undefined when there is no `label`, the caller gave an explicit `folder`, or the server
  // is not recognizably Bridge and may report labels through X-GM-LABELS — a label is then
  // only knowable per message, so the caller scans as before.
  private async resolveLabelFolders(input: SearchEmailsInput): Promise<string[] | undefined> {
    if (!input.label || input.folder?.trim()) {
      return undefined;
    }
    const selectable = (await this.getFolderStructure()).filter((entry) => !entry.flags.includes("\\Noselect"));
    const matches = selectable.filter((entry) => labelMatchesFolder(entry.path, input.label as string));
    if (matches.length > 0) {
      return matches.map((entry) => entry.path);
    }
    // Proton Bridge (recognizable by its Labels/ folders) never reports X-GM-LABELS, so a
    // label that is no folder cannot match any message: answer "nothing" now instead of
    // scanning every folder for 25 s to reach the same empty result (a typo'd label name).
    return selectable.some((entry) => entry.path.startsWith("Labels/")) ? [] : undefined;
  }

  private async resolveSearchFolders(input: SearchEmailsInput): Promise<string[]> {
    if (input.folder?.trim() || input.label || input.mailboxRole) {
      return this.resolveFolders(input.folder);
    }
    const selectable = (await this.getFolderStructure()).filter((entry) => !entry.flags.includes("\\Noselect"));
    const real = selectable.filter((entry) => !isVirtualMailView(entry));
    return (real.length > 0 ? real : selectable).map((entry) => entry.path);
  }

  // True when `path` is this account's Trash folder. Moving a message there is trashing it, whatever tool does
  // the move, so the move tools check this to apply the "trash" permission as well. A folder merely named
  // "Trash" under another path (Folders/Trash) is a different folder.
  async isTrashFolder(path: string): Promise<boolean | undefined> {
    const normalize = (value: string) => trimSlashes(value.trim()).trim().toLowerCase();
    const wanted = normalize(path);
    if (wanted === "trash" || wanted === "inbox.trash") {
      return true;
    }
    try {
      return normalize(await this.resolveSpecialFolder("\\Trash", ["Trash", "INBOX.Trash"])) === wanted;
    } catch {
      // The folder list could not be read, so it is not known whether this is the Trash folder.
      return undefined;
    }
  }

  // Spam can be emptied by itself, so a move there is held to the same rules as a move into Trash.
  async isSpamFolder(path: string): Promise<boolean | undefined> {
    return this.isRoleFolder(path, "\\Junk", ["spam", "junk"]);
  }

  // Moving a message into the Archive folder is archiving it; same idea as isTrashFolder.
  async isArchiveFolder(path: string): Promise<boolean | undefined> {
    return this.isRoleFolder(path, "\\Archive", ["archive", "inbox.archive"]);
  }

  // The folders restore_email may take a message out of under the "restore" permission alone: Trash, Spam and Archive.
  async isRestoreSourceFolder(path: string): Promise<boolean> {
    return (await this.isTrashFolder(path)) === true || (await this.isArchiveFolder(path)) === true || (await this.isSpamFolder(path)) === true;
  }

  private async isRoleFolder(path: string, specialUse: string, standardNames: string[]): Promise<boolean | undefined> {
    const normalize = (value: string) => trimSlashes(value.trim()).trim().toLowerCase();
    const wanted = normalize(path);
    if (standardNames.includes(wanted)) {
      return true;
    }
    try {
      const folder = (await this.getFolderStructure()).find((entry) => entry.specialUse === specialUse);
      return folder !== undefined && normalize(folder.path) === wanted;
    } catch {
      return undefined;
    }
  }

  private async resolveSpecialFolder(
    specialUse: string,
    fallbacks: string[],
  ): Promise<string> {
    const folders = await this.getFolderStructure();

    const bySpecialUse = folders.find((folder) => folder.specialUse === specialUse);
    if (bySpecialUse) {
      return bySpecialUse.path;
    }

    const byFallback = folders.find((folder) =>
      fallbacks.some((fallback) => folder.path.toLowerCase() === fallback.toLowerCase()),
    );
    if (byFallback) {
      return byFallback.path;
    }

    throw new Error(`Unable to find target folder for ${specialUse}`);
  }

  private async findUidByHeader(
    folder: string,
    header: string,
    value: string,
  ): Promise<number | undefined> {
    return this.withMailbox(folder, true, async (client) => {
      const result = await client.search(
        {
          header: {
            [header]: value,
          },
        },
        { uid: true },
      );

      if (!result || result.length === 0) {
        return undefined;
      }

      return [...result].sort((left, right) => right - left)[0];
    });
  }

  // imapflow does NOT produce an Invalid Date for an unparseable RFC 5322 Date header
  // (node_modules/imapflow/lib/tools.js): it leaves envelope.date as the raw header STRING
  // instead of a Date instance. Calling .toISOString() on that unconditionally throws a
  // TypeError inside toSummary(), which runs in every fetch loop — one bad message (common
  // from spam or legacy MUAs, e.g. "Thu, 32 Foo 2024 25:61:00 +9900") aborted the whole
  // folder's getEmails/searchEmails/sync/getEmailById. Treat both shapes explicitly and fall
  // back to undefined (not a crash) when the header truly can't be parsed either way.
  private static safeEnvelopeDateIso(value: unknown): string | undefined {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
    }
    if (typeof value === "string") {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
    }
    return undefined;
  }

  private toSummary(folder: string, message: FetchMessageObject, uidValidity?: string): EmailSummary {
    const flags = [...(message.flags ?? [])];
    const attachments = extractAttachments(message.bodyStructure);

    return {
      id: createEmailId(folder, message.uid, uidValidity),
      folder,
      uid: message.uid,
      seq: message.seq,
      messageId: message.envelope?.messageId,
      inReplyTo: message.envelope?.inReplyTo,
      references: [],
      threadId: message.threadId,
      subject: message.envelope?.subject || "(no subject)",
      from: mapEnvelopeAddresses(message.envelope?.from),
      to: mapEnvelopeAddresses(message.envelope?.to),
      cc: mapEnvelopeAddresses(message.envelope?.cc),
      bcc: mapEnvelopeAddresses(message.envelope?.bcc),
      replyTo: mapEnvelopeAddresses(message.envelope?.replyTo),
      date: SimpleIMAPService.safeEnvelopeDateIso(message.envelope?.date),
      internalDate:
        message.internalDate instanceof Date
          ? message.internalDate.toISOString()
          : message.internalDate,
      isRead: flags.includes("\\Seen"),
      isStarred: flags.includes("\\Flagged"),
      flags,
      size: message.size,
      preview: undefined,
      hasAttachments: attachments.length > 0,
      attachments,
      attachmentText: undefined,
      labels: [...(message.labels ?? [])],
      isAutomated: detectAutomatedFromHeaders(message.headers),
      deliveredTo: parseDeliveredToFromHeaders(message.headers),
    };
  }

  private enrichSummaryFromParsed(
    summary: EmailSummary,
    parsed: ParsedMail,
    includeAttachmentText: boolean,
  ): EmailSummary {
    const parsedAttachments = this.mapParsedAttachments(parsed);
    const htmlText = stripHtmlToText(typeof parsed.html === "string" ? parsed.html : undefined);
    const references = parseMessageIds(this.readHeaderValue(parsed, "references"));

    const enriched = {
      ...summary,
      subject: parsed.subject || summary.subject,
      from: parsed.from ? mapParsedAddresses(parsed.from) : summary.from,
      to: parsed.to ? mapParsedAddresses(parsed.to) : summary.to,
      cc: parsed.cc ? mapParsedAddresses(parsed.cc) : summary.cc,
      bcc: parsed.bcc ? mapParsedAddresses(parsed.bcc) : summary.bcc,
      replyTo: parsed.replyTo ? mapParsedAddresses(parsed.replyTo) : summary.replyTo,
      preview: previewText(redactInlineData(parsed.text) || htmlText || summary.preview),
      references,
      attachments:
        parsedAttachments.length > 0 && parsedAttachments.length >= summary.attachments.length
          ? parsedAttachments
          : summary.attachments,
      hasAttachments: summary.hasAttachments || parsedAttachments.length > 0,
      attachmentText: includeAttachmentText ? this.extractAttachmentSearchText(parsed) : undefined,
    };
    const headers = this.mapHeaders(parsed);
    const securityLevel = assessMail({ ...enriched, text: parsed.text, html: parsed.html, headers, automated: summary.isAutomated }).level;
    // Read by the autoresponder and the rules: they send nothing for mail that failed authentication or is a bounce.
    const returnPath = parsed.headerLines?.find((header) => header.key === "return-path")?.line ?? "";
    return {
      ...enriched,
      securityLevel,
      ...(authVerdict(headers).failed ? { authFailed: true } : {}),
      ...(/^return-path:\s*<\s*>\s*$/i.test(returnPath) ? { nullReturnPath: true } : {}),
    };
  }

  // The text the full-text index keeps beyond the preview (PROTONMAIL_INDEX_BODY_CHARS): the same text, cleaned the
  // same way as the preview, cut at a larger length. Nothing at the default, where the preview is all there is.
  private indexBodyText(parsed: ParsedMail): string | undefined {
    const chars = this.config.runtime?.indexBodyChars ?? DEFAULT_INDEX_BODY_CHARS;
    if (chars <= DEFAULT_INDEX_BODY_CHARS) {
      return undefined;
    }
    const htmlText = stripHtmlToText(typeof parsed.html === "string" ? parsed.html : undefined);
    return previewText(redactInlineData(parsed.text) || htmlText, chars);
  }

  private async parseSource(source: Buffer): Promise<ParsedMail> {
    return parseMail(source);
  }

  // One message mailparser refuses (too many MIME parts, oversized headers) must not stop a listing or the index: it is
  // taken with its envelope only, and with no securityLevel, so nothing acts on it by itself.
  private async parseOrSkip(source: Buffer, emailId: string): Promise<ParsedMail | undefined> {
    try {
      return await this.parseSource(source);
    } catch (error) {
      this.log.warn("A message could not be parsed; only its envelope is used", "SimpleIMAPService", {
        id: emailId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async withParsedSource(summary: EmailSummary, source: Buffer): Promise<EmailSummary> {
    const parsed = await this.parseOrSkip(source, summary.id);
    return parsed ? this.enrichSummaryFromParsed(summary, parsed, false) : summary;
  }

  private async getParsedMailDetail(emailId: string, checkLabel?: string): Promise<{
    detail: EmailDetail;
    parsed: ParsedMail;
  }> {
    const { folder, uid, uidValidity: expectedUidValidity } = parseEmailId(emailId);

    const { enriched, parsed } = await this.withTimeout(
      () => this.withMailbox(folder, true, async (client) => {
        // UIDs can be reused after mailbox recreation (UIDVALIDITY change).
        // This backs content reads used for quoting/forwarding/replying, so a
        // stale id here isn't just a failed fetch — it silently returns a
        // *different real message's* content under a freshly-recomputed,
        // correct-looking-for-that-message new id, with no error at all.
        // Found live: get_email_by_id on a generation-1 id for UID 42 against
        // a generation-2 mailbox with a different message at UID 42 returned
        // that other message's subject/content with no exception. Enforce the
        // same check mutations already do; an id with no embedded
        // uidValidity (pre-this-fix format) still no-ops here via
        // assertMailboxUidValidity's own `if (!expectedUidValidity) return`.
        this.assertMailboxUidValidity(client, expectedUidValidity);
        const message = await client.fetchOne(String(uid), FETCH_DETAIL_QUERY, { uid: true });
        // biome-ignore lint/complexity/useOptionalChain: ImapFlow returns `false`, not undefined; `?.` does not type-check on it
        if (!message || !message.source) {
          throw new Error(`Email not found for id ${emailId}`);
        }

        const summary = this.toSummary(folder, message, (client.mailbox || undefined)?.uidValidity?.toString());
        const parsed = await this.parseSource(message.source);
        const enriched = this.enrichSummaryFromParsed(summary, parsed, true);
        return { enriched, parsed };
      }),
      BULK_ITEM_TIMEOUT_MS,
      `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms fetching email ${emailId}`,
    );

    // toSummary's `labels` comes from imapflow's `labels` fetch field, which
    // maps to Gmail's X-GM-LABELS extension — Proton Bridge doesn't
    // implement it, so that field is always empty here regardless of the
    // message's real Proton labels (applied via updateMessageLabels's COPY
    // to a Labels/<name> virtual folder). Found live: a message freshly
    // labeled and confirmed present in Labels/mcptest-label still read back
    // labels:[]. Resolve them the same way updateMessageLabels's own
    // label-removal path already does — a bounded Message-ID search across
    // known label folders — for this single-message detail fetch only;
    // doing this per-message in a bulk list (getEmails/searchEmails) would
    // multiply IMAP round-trips by folder count and isn't worth that cost.
    // Must run AFTER the mailbox lock above is released: withMailbox holds a
    // single-client exclusive lock per call, and resolveMessageLabels needs
    // to select other folders on that same client — calling it from inside
    // the outer withMailbox's callback deadlocked (found immediately, live,
    // the very first time this ran: `read` never returned).
    const resolvedLabels = await this.resolveMessageLabels(enriched.messageId, folder, checkLabel);
    const detail: EmailDetail = {
      ...enriched,
      labels: resolvedLabels.length > 0 ? resolvedLabels : enriched.labels,
      // parsed.text (the sender's own authored plain-text part, when
      // present) is left untouched — only the HTML-only fallback goes
      // through Markdown conversion instead of stripHtmlToText, so links,
      // lists, and emphasis survive instead of being discarded outright.
      // This raw text is reused as-is by reply/forward composition
      // (buildReplyText/buildForwardText in index.ts) — quote-folding for
      // display happens later, only in the tool-output formatting layer
      // (formatEmailDetailOutput), so composing a reply or forward still
      // quotes the real original rather than a folded marker.
      text: this.maybeShortenLinks(redactInlineData(parsed.text) || htmlToMarkdown(typeof parsed.html === "string" ? parsed.html : undefined)),
      html: parsed.html,
      headers: this.mapHeaders(parsed),
    };

    this.messageCache.set(detail.id, detail);
    this.capMessageCache();
    return { detail, parsed };
  }

  private async resolveMessageLabels(messageId: string | undefined, ownFolder: string, checkLabel?: string): Promise<string[]> {
    // Undo must know whether this label was present, even beyond the best-effort listing budget.
    if (checkLabel) {
      const path = checkLabel.startsWith("Labels/") ? checkLabel : `Labels/${checkLabel}`;
      if (path === ownFolder) return [path];
      if (!messageId) throw new Error("Cannot verify label membership without a Message-ID");
      return this.withTimeout(() => this.withMailbox(path, true, async (client) => {
        const found = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
        if (!found) throw new Error(`Cannot verify label ${path}`);
        return found.length ? [path] : [];
      }), LABEL_RESOLVE_PER_FOLDER_TIMEOUT_MS, `Timed out checking label ${path}`);
    }
    if (!messageId) {
      return [];
    }

    const folders = await this.getFolders();
    const labelFolders = folders
      .map((entry) => entry.path)
      .filter((path) => path.startsWith("Labels/") && path !== ownFolder)
      // Bound the IMAP round-trips for accounts with many labels.
      .slice(0, 20);

    // No bound here used to mean this ran up to 20 sequential SELECT+SEARCH
    // round trips on every single get_email_by_id/get_emails_by_ids call,
    // each vulnerable to hanging behind the perpetual IDLE watcher's
    // connection churn — with no per-folder timeout, one wedged folder hung
    // this entire (single-email!) read forever. Reproduced live: get_email_by_id
    // on two different, unremarkable messages both hung indefinitely.
    // A per-folder timeout plus an overall budget bounds the worst case —
    // labels are a best-effort enrichment already (see the catch below), not
    // something worth blocking the whole read on.
    const loopDeadline = Date.now() + LABEL_RESOLVE_BUDGET_MS;
    const labels: string[] = [];
    for (const labelFolder of labelFolders) {
      if (Date.now() >= loopDeadline) {
        break;
      }
      try {
        const found = await this.withTimeout(
          () => this.withMailbox(labelFolder, true, async (client) => {
            const uids = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
            return Array.isArray(uids) && uids.length > 0;
          }),
          LABEL_RESOLVE_PER_FOLDER_TIMEOUT_MS,
          `Timed out after ${LABEL_RESOLVE_PER_FOLDER_TIMEOUT_MS}ms resolving label ${labelFolder}`,
        );
        if (found) {
          labels.push(labelFolder);
        }
      } catch {
        // Best-effort — a transient SELECT/SEARCH failure (or timeout) on
        // one label folder shouldn't fail the whole read.
      }
    }
    return labels;
  }

  private readHeaderValue(parsed: ParsedMail | undefined, headerName: string): string | undefined {
    if (!parsed) {
      return undefined;
    }

    const value = parsed.headers.get(headerName);
    if (Array.isArray(value)) {
      return value.map((entry) => String(entry)).join(" ");
    }
    if (value === undefined || value === null) {
      return undefined;
    }
    return String(value);
  }

  private extractAttachmentSearchText(parsed: ParsedMail): string | undefined {
    const parts = (parsed.attachments ?? [])
      .flatMap((attachment) => {
        // Guard against zero-byte attachments to avoid calling toString() on empty content
        if (!attachment.content || attachment.content.length === 0) {
          return [];
        }

        if (attachment.content.length > MAX_ATTACHMENT_TEXT_BYTES) {
          return [];
        }

        const contentType = mimeHeaderString(attachment.contentType).toLowerCase() || undefined;
        if (contentType === "text/html") {
          return [stripHtmlToText(attachment.content.toString("utf8")) || ""];
        }

        if (contentType === "text/calendar") {
          return [summarizeCalendarText(attachment.content.toString("utf8")) || ""];
        }

        if (isTextLikeMimeType(contentType)) {
          // GAP-13: mailparser decodes text/* parts to UTF-8 before populating
          // attachment.content, so utf8 is correct here. If a charset parameter
          // is present on a non-utf8/ascii encoding and mailparser couldn't convert
          // it (e.g. an obscure EBCDIC variant), we fall back to latin1, which is
          // a safe lossless representation of any single-byte encoding.
          // iconv-lite would handle multi-byte non-UTF charsets more correctly but
          // is not a current dependency.
          let decoded: string;
          try {
            decoded = attachment.content.toString("utf8");
            // Detect common replacement-character pattern indicating wrong encoding
            if (decoded.includes("�")) {
              decoded = attachment.content.toString("latin1");
            }
          } catch {
            decoded = attachment.content.toString("latin1");
          }
          return [previewText(decoded, 8_000) || ""];
        }

        return [];
      })
      .filter(Boolean);

    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  private mapParsedAttachments(parsed?: ParsedMail): EmailDetail["attachments"] {
    const attachments = parsed?.attachments ?? [];
    return attachments.map((attachment, index) => {
      const headers = attachmentHeaderStrings(attachment);
      const classification = classifyAttachment(headers);

      return {
        id: attachments.length === 1 ? attachment.checksum || headers.cid || "attachment-1" : attachment.partId || `attachment-${index + 1}`,
        part: attachment.partId ?? undefined,
        filename: headers.filename,
        contentType: headers.contentType,
        size: attachment.size,
        disposition: headers.disposition,
        cid: headers.cid,
        checksum: attachment.checksum,
        isInline: headers.disposition === "inline",
        kind: classification.kind,
        isCalendarInvite: classification.isCalendarInvite,
        isSignature: classification.isSignature,
      };
    });
  }

  private mapParsedAttachmentsWithContent(
    parsed: ParsedMail,
  ): Array<EmailDetail["attachments"][number] & { content: Buffer; checksum?: string; charset?: string }> {
    const attachments = parsed.attachments ?? [];
    return attachments.map((attachment, index) => {
      const headers = attachmentHeaderStrings(attachment);
      return {
        id: attachments.length === 1 ? attachment.checksum || headers.cid || "attachment-1" : attachment.partId || `attachment-${index + 1}`,
        part: attachment.partId ?? undefined,
        filename: headers.filename,
        contentType: headers.contentType,
        size: attachment.size,
        disposition: headers.disposition,
        cid: headers.cid,
        checksum: attachment.checksum,
        isInline: headers.disposition === "inline",
        ...classifyAttachment(headers),
        content: attachment.content,
        charset: (attachment.headers?.get?.("content-type") as { params?: { charset?: string } } | undefined)?.params?.charset,
      };
    });
  }

  private mapHeaders(parsed?: ParsedMail): Record<string, unknown> {
    if (!parsed) {
      return {};
    }

    const headers = Object.fromEntries(
      [...parsed.headers.entries()].map(([key, value]) => [key, mapHeaderValue(value)]),
    );
    // mailparser's `list` picks an address out of almost anything; unsubscribing reads the header as written.
    const unsubscribe = (parsed.headerLines ?? []).filter((header) => header.key === "list-unsubscribe").map((header) => header.line.slice(header.line.indexOf(":") + 1));
    return unsubscribe.length > 0 ? { ...headers, "list-unsubscribe": unsubscribe } : headers;
  }

  private updateCachedMessage(
    emailId: string,
    updater: (email: EmailSummary) => EmailSummary,
  ): void {
    const cached = this.messageCache.get(emailId);
    if (!cached) {
      return;
    }

    this.messageCache.set(emailId, updater(cached));
    this.capMessageCache();
  }

  // See MAX_MESSAGE_CACHE_SIZE above. Map preserves insertion order, so
  // `.keys().next().value` is the oldest entry — evicting it approximates
  // LRU well enough for a bound, not a strict LRU (there's no read-time
  // promotion elsewhere in this cache).
  private capMessageCache(): void {
    while (this.messageCache.size > MAX_MESSAGE_CACHE_SIZE) {
      const oldestKey = this.messageCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.messageCache.delete(oldestKey);
    }
  }

  private async getParsedAttachment(
    emailId: string,
    attachmentId: string,
  ): Promise<
    EmailDetail["attachments"][number] & {
      content: Buffer;
      checksum?: string;
    }
  > {
    const { detail, parsed } = await this.getParsedMailDetail(emailId);
    const attachments = this.mapParsedAttachmentsWithContent(parsed);

    // An id is exact. A checksum or a filename is a convenience, and a filename is not unique: two
    // attachments can both be "image.png". Returning the first one silently would hand back the wrong file.
    const byId = attachments.find((attachment) => attachment.id === attachmentId);
    if (byId) return byId;
    const candidates = attachments.filter(
      (attachment) => attachment.checksum === attachmentId || attachment.filename === attachmentId,
    );
    if (candidates.length === 0) {
      throw new Error(`Attachment ${attachmentId} not found on email ${detail.id}`);
    }
    if (candidates.length > 1) {
      throw new Error(
        `${candidates.length} attachments on email ${detail.id} match "${attachmentId}". Use one of these ids instead: ${candidates.map((candidate) => candidate.id ?? "(no id)").join(", ")}`,
      );
    }
    return candidates[0];
  }

  private async assertAttachmentWithinInlineLimit(emailId: string, attachmentId: string): Promise<void> {
    const { folder, uid } = parseEmailId(emailId);
    const estimatedSize = await this.withMailbox(folder, true, async (client) => {
      const message = await client.fetchOne(String(uid), FETCH_SUMMARY_QUERY, { uid: true });
      if (!message) {
        throw new Error(`Email not found for id ${emailId}`);
      }

      const attachment = extractAttachments(message.bodyStructure).find(
        (candidate) =>
          candidate.id === attachmentId ||
          candidate.part === attachmentId ||
          candidate.filename === attachmentId ||
          candidate.checksum === attachmentId,
      );
      return attachment?.size ?? this.findAttachmentEstimatedSize(message.bodyStructure, attachmentId);
    });

    const maxInlineBytes = (this.config.runtime.maxInlineBytes ?? 40) * 1024;
    if (estimatedSize !== undefined && estimatedSize > maxInlineBytes * 1.5) {
      throw new Error(
        `Attachment too large for inline delivery (estimated ${estimatedSize} bytes). Use saveTo parameter.`,
      );
    }
  }

  private findAttachmentEstimatedSize(structure: unknown, attachmentId: string): number | undefined {
    if (!structure || typeof structure !== "object") {
      return undefined;
    }

    const node = structure as {
      part?: unknown;
      id?: unknown;
      size?: unknown;
      octets?: unknown;
      dispositionParameters?: { filename?: unknown };
      parameters?: { name?: unknown; filename?: unknown };
      childNodes?: unknown[];
    };
    const filename =
      typeof node.dispositionParameters?.filename === "string"
        ? node.dispositionParameters.filename
        : typeof node.parameters?.name === "string"
          ? node.parameters.name
          : typeof node.parameters?.filename === "string"
            ? node.parameters.filename
            : undefined;

    if (node.part === attachmentId || node.id === attachmentId || filename === attachmentId) {
      if (typeof node.size === "number") {
        return node.size;
      }
      if (typeof node.octets === "number") {
        return node.octets;
      }
    }

    for (const child of node.childNodes ?? []) {
      const childSize = this.findAttachmentEstimatedSize(child, attachmentId);
      if (childSize !== undefined) {
        return childSize;
      }
    }

    return undefined;
  }

  async sentCopyVerify(
    messageId: string,
    sentFolder: string,
    maxWaitMs = 30_000,
  ): Promise<{ found: boolean; uid?: number }> {
    const intervalMs = 3_000;
    const deadline = Date.now() + maxWaitMs;

    try {
      const folders = await this.getFolders();
      const sentNames = ["Sent", "Sent Mail", "Sent Messages", "INBOX.Sent"];
      const bySpecialUse = folders.find((folder) => folder.specialUse === "\\Sent");
      const byName = sentNames
        .map((name) => folders.find((folder) => folder.name === name || folder.path === name))
        .find((folder): folder is FolderInfo => Boolean(folder));
      const resolvedSentFolder = bySpecialUse?.path ?? byName?.path ?? sentFolder;

      while (Date.now() < deadline) {
        const uid = await this.withMailbox(resolvedSentFolder, true, async (client) => {
          const result = await client.search(
            { header: { "Message-ID": messageId } },
            { uid: true },
          );
          return Array.isArray(result) && result.length > 0 ? result[0] : undefined;
        }).catch(() => undefined);

        if (uid !== undefined) {
          return { found: true, uid };
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
      }
    } catch {
      // never throw
    }

    return { found: false };
  }

  private async _throttle(delayMs: number): Promise<void> {
    if (delayMs <= 0) {
      return;
    }
    const elapsed = Date.now() - this._lastOpTs;
    const gap = delayMs - elapsed;
    if (gap > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, gap));
    }
    this._lastOpTs = Date.now();
  }

  // Bounds one IMAP round trip that would otherwise hang forever if it's
  // wedged behind connection churn. Does NOT cancel the underlying command —
  // imapflow has no way to abort an in-flight request — so on timeout we
  // also force a disconnect, otherwise the abandoned command would still be
  // holding the mailbox lock the *next* item's withMailbox() call needs,
  // turning "one slow item" into "every item after it hangs too."
  // Public: index.ts's applyBatchEmailAction (batch_email_action/apply_thread_action)
  // reuses this exact per-item timeout+reconnect behavior rather than
  // duplicating it, since it drives the same shared IMAP connection.
  // Given a function, what it starts is told when the wait is over (assertStillWanted), so it sends no move afterwards.
  async withTimeout<T>(work: Promise<T> | (() => Promise<T>), ms: number, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let stuck: ImapFlow | undefined;
    const scope: CallScope = { expired: false, outer: this.callScope.getStore() };
    const promise = typeof work === "function" ? this.callScope.run(scope, work) : work;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Queued behind another operation says nothing about the connection. Queued with the lock free means
            // the SELECT itself is not answered.
            const { client, holding } = scope;
            if (client && (holding || !this.lockedClients.has(client))) stuck = client;
            scope.expired = true;
            reject(new Error(message));
          }, ms);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (stuck) await this.dropClient(stuck);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private assertMailboxUidValidity(client: ImapFlow, expectedUidValidity?: string): void {
    if (!expectedUidValidity) {
      return;
    }

    const mailbox = client.mailbox || undefined;
    if (mailbox?.uidValidity?.toString() !== expectedUidValidity) {
      throw new Error(UID_VALIDITY_MISMATCH_ERROR);
    }
  }

  // Distinguishes a bulk batch's execution-time generation mismatch (caught
  // here, from assertMailboxUidValidity re-checking the whole resolved set
  // right before the mutation) from the per-id "this one id's own embedded
  // generation was stale" filtering resolveUidsForBulkOp already does before
  // the batch ever gets here. Both ultimately trace back to the same
  // UID_VALIDITY_MISMATCH_ERROR wording, but callers need to tell them apart:
  // this one means the *entire* resolved batch was invalidated by a mailbox
  // change after resolution, not just some individual ids.
  private bulkExecutionErrorMessage(err: unknown): string {
    if (err instanceof Error && err.message === UID_VALIDITY_MISMATCH_ERROR) {
      return `Bulk operation aborted: the mailbox's UIDVALIDITY changed after this batch's UIDs were resolved and before the mutation ran, invalidating the entire resolved batch (not just individual ids). ${UID_VALIDITY_MISMATCH_ERROR}`;
    }
    return String(err);
  }

  // Where a save with no path given goes. Attachments are only meant to be written into the configured
  // download directory (PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR); the server's private data directory is only the
  // fallback when none is configured.
  // A relative outputPath is relative to the download directory (as saveTo is), not to wherever the server happens to
  // run; the guard below would refuse most of those anyway.
  private resolveOutputPath(outputPath: string): string {
    const allowed = this.config.runtime?.allowFileDownloadDir?.trim();
    return allowed && !isAbsolute(outputPath) ? join(resolve(allowed), outputPath) : outputPath;
  }

  private defaultAttachmentDir(): string {
    const allowed = this.config.runtime?.allowFileDownloadDir;
    return allowed ? resolve(allowed) : join(this.config.dataDir, "attachments");
  }

  private async writeAttachmentToPath(
    emailId: string,
    attachment: EmailDetail["attachments"][number] & { content: Buffer; checksum?: string },
    outputPath?: string,
  ): Promise<AttachmentContentResult> {
    let outputFilePath: string;
    if (!outputPath) {
      // No caller-supplied outputPath: attachments land in a shared default
      // per-message directory keyed only by their own (sanitized) filename,
      // so two attachments sharing a name — in this batch, or left over from
      // a prior save — must never silently clobber each other. Resolve the
      // final on-disk name via atomic exclusive-create instead of the
      // explicit-outputPath branch below, which already gets its uniqueness
      // and containment guarantees from the caller (saveAttachments' usedPaths
      // dedup) and guardAttachmentOutputPath.
      //
      // This default path writes into config.dataDir with no "which account"
      // ambiguity check otherwise — unlike the explicit-outputPath branch,
      // which has no account ambiguity to begin with (the caller names an
      // exact destination). Same guard as the other dataDir-backed stores
      // (AuditService, DeliveryQueueService, etc.); SimpleIMAPService isn't a
      // loadUnlocked()-per-JSON-store class, so it gets its own
      // once-per-instance flag instead of reusing that pattern.
      if (!this.identityChecked) {
        await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);
        this.identityChecked = true;
      }
      const filename = sanitizeFileName(attachment.filename, attachment.id || "attachment");
      const dirPath = dirname(this.guardDefaultOutputPath(join(this.defaultAttachmentDir(), attachmentDirName(emailId), filename)));
      // 0o700/0o600: this writes the user's own private email content — restrict
      // it to the owner regardless of the destination directory's own permissions.
      await mkdir(dirPath, { recursive: true, mode: 0o700 });
      outputFilePath = await writeFileUnique(dirPath, filename, attachment.content);
    } else {
      outputFilePath = await this.resolveAttachmentOutputPath(emailId, attachment, outputPath);
      const named = resolve(this.resolveOutputPath(outputPath));
      const inFolder = /[\\/]$/.test(outputPath) || (await stat(named).then((info) => info.isDirectory(), () => false));
      // 0o700/0o600: this writes the user's own private email content — restrict
      // it to the owner regardless of the destination directory's own permissions.
      await mkdir(dirname(outputFilePath), { recursive: true, mode: 0o700 });
      // A folder was named, so the file name comes from the message: it must not replace what is there. A file named
      // by the caller is replaced, as asked.
      if (inFolder) outputFilePath = await writeFileUnique(dirname(outputFilePath), basename(outputFilePath), attachment.content);
      else await writeFileNoFollow(outputFilePath, attachment.content);
    }

    return this.attachmentSaveResult(emailId, attachment, outputFilePath);
  }

  // What a save returns: where the file is (absolute), how many bytes were written and their SHA-256, so a follow-up
  // (an upload to Proton Drive, a checksum comparison) can use the file without reading it again.
  private attachmentSaveResult(
    emailId: string,
    attachment: EmailDetail["attachments"][number] & { content: Buffer; checksum?: string },
    outputFilePath: string,
  ): AttachmentContentResult {
    return {
      emailId,
      attachment: {
        id: attachment.id,
        filename: attachment.filename,
        contentType: attachment.contentType,
        size: attachment.size,
        disposition: attachment.disposition,
        cid: attachment.cid,
        checksum: attachment.checksum,
        isInline: attachment.isInline,
        kind: attachment.kind,
        isCalendarInvite: attachment.isCalendarInvite,
        isSignature: attachment.isSignature,
      },
      outputPath: resolve(outputFilePath),
      bytes: attachment.content.length,
      sha256: createHash("sha256").update(attachment.content).digest("hex"),
    };
  }

  // One attachment of a batch saved flat into a folder under its dated name. Never replaces a file that is already there
  // (a name taken gets " (1)", " (2)"...), and the folder passes the same guards as outputPath, or as the default folder.
  private async writeAttachmentDated(
    emailId: string,
    attachment: EmailDetail["attachments"][number] & { content: Buffer; checksum?: string },
    folder: { outputPath?: string; defaultName: string },
    name: string,
  ): Promise<AttachmentContentResult> {
    let dirPath: string;
    if (folder.outputPath) {
      dirPath = dirname(this.guardAttachmentOutputPath(join(resolve(this.resolveOutputPath(folder.outputPath)), name)));
    } else {
      if (!this.identityChecked) {
        await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);
        this.identityChecked = true;
      }
      dirPath = dirname(this.guardDefaultOutputPath(join(this.defaultAttachmentDir(), sanitizeFileName(folder.defaultName, "attachments"), name)));
    }
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    const outputFilePath = await writeFileUnique(dirPath, name, attachment.content);
    return this.attachmentSaveResult(emailId, attachment, outputFilePath);
  }

  // Returns the validated real path so callers write through the same
  // resolved path they just checked, instead of re-deriving it — re-deriving
  // left a TOCTOU window where a symlink swapped in between validation and
  // write could redirect the write outside allowDir even though the check
  // passed. Returning the already-realpath'd path collapses that into the
  // single unavoidable race between this check and the actual write.
  private guardAttachmentOutputPath(outputPath: string): string {
    const allowDir = (this.config.runtime?.allowFileDownloadDir ?? optionalEnv("PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR"))?.trim();
    if (!allowDir) {
      throw new Error(`outputPath requires PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR to be configured. ${attachFolderHelp(this.config.runtime?.driveFolder, "PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR")}`);
    }

    const targetPath = resolve(outputPath);
    // The download directory itself may be created (writeAttachmentToDownloadDir does the same), e.g. after
    // the user deleted their Downloads folder.
    mkdirSync(resolve(allowDir), { recursive: true, mode: 0o700 });
    const allowedRealPath = realpathSync(resolve(allowDir));
    // Canonicalise the part of the target that exists (following symlinks) and keep the rest as written:
    // a save into a directory that does not exist yet is fine as long as the deepest existing ancestor is
    // inside the download directory. Checked before anything is created.
    let existing = targetPath;
    while (!existsSync(existing)) {
      const parent = dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    let existingReal: string;
    try {
      existingReal = realpathSync(existing);
    } catch {
      throw new Error(`Output path cannot be resolved: ${targetPath}`);
    }
    const targetRealPath = existing === targetPath ? existingReal : join(existingReal, relative(existing, targetPath));

    if (!isPathInside(allowedRealPath, targetRealPath)) {
      throw new Error("outputPath path escapes the allowed directory.");
    }
    // The download directory may contain the server's own data directory ($HOME does): never save into that.
    if (isInsideServerState(targetRealPath, this.config)) {
      throw new Error("outputPath is inside the server's own data directory or configuration, which attachments are never saved to.");
    }
    return targetRealPath;
  }


  // The per-message folder under the default directory has a predictable name: a symbolic link planted there must not
  // take the file elsewhere. Only the folders are checked, as every writer refuses to follow a link at the file itself.
  private guardDefaultOutputPath(target: string): string {
    const base = this.defaultAttachmentDir();
    // Nothing can have been planted below a directory that does not exist yet.
    if (!existsSync(base)) return target;
    const folder = dirname(target);
    let existing = folder;
    while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
    let real: string | undefined;
    try {
      real = join(realpathSync(existing), relative(existing, folder));
    } catch {
      // a link that leads nowhere
    }
    if (real === undefined || !isPathInside(realpathSync(base), real) || isInsideServerState(real, this.config)) {
      throw new Error(`The default save folder leads outside the directory it belongs in (a symbolic link?): ${folder}. Remove it, or pass outputPath.`);
    }
    return target;
  }

  private async resolveAttachmentOutputPath(
    emailId: string,
    attachment: { id?: string; filename?: string },
    outputPath?: string,
  ): Promise<string> {
    const filename = sanitizeFileName(attachment.filename, attachment.id || "attachment");
    if (!outputPath) {
      return this.guardDefaultOutputPath(join(this.defaultAttachmentDir(), attachmentDirName(emailId), filename));
    }

    // Whether a directory was meant has to be read from the string as given: resolve() strips a trailing slash.
    const wantsDirectory = /[\\/]$/.test(outputPath);
    const resolved = resolve(this.resolveOutputPath(outputPath));
    try {
      const existing = await stat(resolved);
      if (existing.isDirectory()) {
        const directoryTarget = join(resolved, filename);
        return this.guardAttachmentOutputPath(directoryTarget);
      }
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code !== "ENOENT"
      ) {
        throw error;
      }
    }

    if (wantsDirectory) {
      const directoryTarget = join(resolved, filename);
      return this.guardAttachmentOutputPath(directoryTarget);
    }

    return this.guardAttachmentOutputPath(resolved);
  }

  private exportStem(emailId: string): string {
    const account = createHash("sha256").update(this.config.smtp.username).digest("hex").slice(0, 12);
    return `${account}_${emailId.replace(/[/:]/g, "_")}`;
  }

  private async writeExport(resolvedPath: string, outputPath: string | undefined, content: Buffer): Promise<string> {
    await mkdir(dirname(resolvedPath), { recursive: true, mode: 0o700 });
    // Compared by name: the guard may return a canonical path (/private/var vs /var), so the full paths can differ even for an explicit file.
    if (!outputPath || basename(resolvedPath) !== basename(resolve(this.resolveOutputPath(outputPath)))) {
      return writeFileUnique(dirname(resolvedPath), basename(resolvedPath), content);
    }
    await writeFileNoFollow(resolvedPath, content);
    return resolvedPath;
  }

  // Saves a message's raw RFC822 source to disk as a .eml file — the migration/
  // backup counterpart to importEmail. Reuses the same PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR
  // guard as attachment saving, since this writes arbitrary caller-controlled paths.
  async exportEmail(emailId: string, outputPath?: string): Promise<{ emailId: string; outputPath: string }> {
    // Validate the output path (PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR, escape
    // guard) before the IMAP fetch, not after — no point spending a network
    // round-trip on a request that was always going to fail validation.
    const resolvedPath = await this.resolveAttachmentOutputPath(
      emailId,
      { filename: `${this.exportStem(emailId)}.eml` },
      outputPath,
    );

    const { source } = await this.fetchRawMessage(emailId);

    return { emailId, outputPath: await this.writeExport(resolvedPath, outputPath, source) };
  }

  private async fetchRawMessage(emailId: string): Promise<{ source: Buffer; internalDate?: Date | string }> {
    const { folder, uid, uidValidity: expectedUidValidity } = parseEmailId(emailId);
    return this.withMailbox(folder, true, async (client) => {
      // Same stale-id protection as getParsedMailDetail: UIDs can be reused
      // after mailbox recreation (UIDVALIDITY change), so without this check
      // a stale id here would silently export a different real message's
      // content under the requested (now-wrong) id. An id with no embedded
      // uidValidity (pre-this-fix format) still no-ops here via
      // assertMailboxUidValidity's own `if (!expectedUidValidity) return`.
      this.assertMailboxUidValidity(client, expectedUidValidity);
      const message = await client.fetchOne(String(uid), { uid: true, source: true, internalDate: true }, { uid: true });
      // biome-ignore lint/complexity/useOptionalChain: ImapFlow returns `false`, not undefined; `?.` does not type-check on it
      if (!message || !message.source) {
        throw new Error(`Email not found for id ${emailId}`);
      }
      return { source: message.source, internalDate: message.internalDate };
    });
  }

  // Copies of a message in real folders, Trash, Spam and Drafts first: for one seen only through All Mail or a label,
  // whether or not those folders are indexed. Bounded in time; past the deadline the folder stays unknown.
  private async *findHomeCopies(messageId: string, deadline: number): AsyncGenerator<ThreadCopy> {
    const folders = (await this.getFolderStructure().catch(() => []))
      .filter((entry) => !entry.noselect && !isVirtualMailView(entry))
      .map((entry) => ({ path: entry.path, excluded: excludedFolderKind(entry.path, entry.specialUse) }))
      .sort((left, right) => Number(!left.excluded) - Number(!right.excluded));
    for (const { path, excluded } of folders) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let emailIds: string[];
      try {
        emailIds = await this.withTimeout(
          () => this.withMailbox(path, true, async (client) => {
            const found = await client.search({ header: { "Message-ID": messageId } }, { uid: true });
            const uidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
            return (Array.isArray(found) ? found : []).slice(-5).map((uid) => createEmailId(path, uid, uidValidity));
          }),
          Math.min(remaining, LABEL_RESOLVE_PER_FOLDER_TIMEOUT_MS),
          `Timed out looking for a message in ${path}`,
        );
      } catch {
        continue;
      }
      // Yielded outside the mailbox lock: reading the copy takes it again.
      for (const emailId of emailIds) yield { emailId, folder: path, excluded, virtual: false };
    }
  }

  // The printable counterpart of exportEmail: the same destination rules, an HTML page or a PDF made from it.
  // thread, when given, names the messages of the requested one's conversation, oldest first.
  async exportPrintable(
    emailId: string,
    options: { format: "html" | "pdf"; outputPath?: string; thread?: (messageId: string | undefined) => Promise<ThreadCandidate[]> },
  ): Promise<{ emailId: string; outputPath: string; format: "html" | "pdf"; messageCount: number; notes?: string[] }> {
    const { format, outputPath, thread } = options;
    // As in exportEmail, everything that can be refused is refused before the IMAP fetch.
    const resolvedPath = await this.resolveAttachmentOutputPath(
      emailId,
      { filename: `${this.exportStem(emailId)}${thread ? "_thread" : ""}.${format}` },
      outputPath,
    );
    const browser = format === "pdf" ? findPdfBrowser(this.config.runtime?.pdfBrowser) : undefined;

    const read = async (id: string): Promise<LoadedMessage> => {
      const { source, internalDate } = await this.fetchRawMessage(id);
      const parsed = await this.parseSource(source);
      // Only names and sizes of attachments are printed; their bytes must not pile up across a conversation.
      for (const attachment of parsed.attachments ?? []) attachment.content = Buffer.alloc(0);
      const { folder } = parseEmailId(id);
      return { parsed, internalDate, folders: [folder], virtual: isVirtualMailView({ path: folder }) };
    };
    const requested = await read(emailId);
    let deadline: number | undefined;
    const locate = (messageId: string) => this.findHomeCopies(messageId, (deadline ??= Date.now() + LOCATE_BUDGET_MS));
    const { messages, notices } = thread
      ? await assemblePrintableThread(emailId, requested, await thread(requested.parsed.messageId), read, { locate })
      : { messages: [requested], notices: [] };

    const html = renderPrintableHtml(messages, notices);
    const content = browser ? await renderPdf(html, browser, this.pdfRenderDeps) : Buffer.from(html, "utf8");
    return { emailId, outputPath: await this.writeExport(resolvedPath, outputPath, content), format, messageCount: messages.length, ...(notices.length ? { notes: notices } : {}) };
  }

  // Imports a raw RFC822 message (e.g. a .eml exported from another provider)
  // into a folder via IMAP APPEND — the migration/backup counterpart to
  // exportEmail. Mirrors upsertRemoteDraft's APPEND + APPENDUID-or-fallback
  // pattern.
  async importEmail(input: {
    raw: Buffer;
    targetFolder?: string;
    flags?: string[];
    internalDate?: Date;
  }): Promise<{ folder: string; uid?: number; emailId?: string; alreadyExists?: boolean; existingEmailId?: string }> {
    const folder = input.targetFolder?.trim() || (await this.resolveSpecialFolder("\\Inbox", ["INBOX"]));

    // Parse the Message-ID up front (before APPEND, not after) so it can
    // also be used to dedup against a prior import of the exact same raw
    // message — e.g. a migration script re-run, or the same .eml handed to
    // import_email twice. IMAP APPEND has no concept of "already exists",
    // so without this check every re-run silently created another
    // duplicate copy. If the message doesn't carry a parseable Message-ID,
    // there's nothing to dedup against — fall through to a normal import,
    // same as before this fix (not a regression).
    let messageId: string | undefined;
    let subject: string | undefined;
    let sentAt: Date | undefined;
    let sender: string | undefined;
    try {
      const parsed = await this.parseSource(input.raw);
      sender = parsed.from?.value?.[0]?.address;
      messageId = parsed.messageId;
      subject = parsed.subject;
      sentAt = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? parsed.date : undefined;
    } catch {
      // Best-effort — an unparseable message still gets imported below.
    }
    // The server's own INTERNALDATE decides where the message sorts. Without one, every import was stamped
    // with the time of the import, so migrated mail from years ago sat at the top as if it had just arrived.
    // The Date header is the best record of when it really came; a missing, unreadable or future one is not.
    const now = Date.now();
    const internalDate = input.internalDate ?? (sentAt && sentAt.getTime() <= now + 24 * 60 * 60 * 1000 ? sentAt : new Date(now));

    if (messageId) {
      let existingFolderUidValidity: string | undefined;
      const existingUid = await this.withTimeout(
        () => this.withMailbox(folder, true, async (client) => {
          existingFolderUidValidity = (client.mailbox || undefined)?.uidValidity?.toString();
          const uids = await client.search({ header: { "Message-ID": messageId! } }, { uid: true });
          return Array.isArray(uids) && uids.length > 0 ? uids[uids.length - 1] : undefined;
        }),
        BULK_ITEM_TIMEOUT_MS,
        `Timed out after ${BULK_ITEM_TIMEOUT_MS}ms checking for an existing import of ${messageId} in ${folder}`,
      );
      // No .catch(): a failed check used to be treated as "not there" and the import went ahead, so a retry of
      // an import whose check had failed could silently create a duplicate. The error is raised instead.

      if (existingUid !== undefined) {
        const existingEmailId = createEmailId(folder, existingUid, existingFolderUidValidity);
        return { folder, uid: existingUid, emailId: existingEmailId, alreadyExists: true, existingEmailId };
      }
    }

    // Recorded first: imported mail never triggers the autoresponder, a rule or a new-mail event.
    // (A service built without a data directory, as a library may, has no background sync to keep it from.)
    if (this.config.dataDir) await recordImported(this.config.dataDir, { messageId, internalDate, subject, sentAt, from: sender });
    const client = await this.ensureConnected();
    const appended = await client.append(folder, input.raw, input.flags ?? [], internalDate);
    if (!appended) {
      throw new Error(`Server did not append the imported message into ${folder}`);
    }

    let uid = appended.uid;
    if (!uid && messageId) {
      uid = await this.findUidByHeader(folder, "message-id", messageId);
    }

    // Best-effort, same reasoning as upsertRemoteDraft's identical lookup —
    // append() doesn't guarantee `folder` stays selected on this client, so
    // STATUS (works on a non-selected mailbox) is used instead of trusting
    // client.mailbox here. A failure just falls back to the no-uidValidity
    // format, same as before this field existed.
    const uidValidity = appended.uidValidity?.toString() ?? (uid ? await this.getMailboxUidValidity(folder).catch(() => undefined) : undefined);

    this.folderCache = undefined;
    this.lastSyncAt = new Date().toISOString();

    return { folder, uid, emailId: uid ? createEmailId(folder, uid, uidValidity) : undefined };
  }
}
