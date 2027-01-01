import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { readRegularFile } from "../utils/regular-file.js";
import { dirname, join } from "node:path";
import type {
  ActionableThreadSummary,
  EmailAddress,
  EmailSummary,
  FolderInfo,
  MailboxChange,
  MailboxLabel,
  MailboxMessage,
  MailboxMessageLocation,
  LocalIndexStatus,
  MailboxSyncCheckpoint,
  ProtonMailConfig,
  SearchEmailsInput,
  ThreadDetail,
  ThreadSummary,
  VolumeTrendPoint,
} from "../types/index.js";
import { ensureAccountIdentityMatches } from "../utils/account-identity.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import {
  DEFAULT_INDEX_BODY_CHARS,
  createEmailId,
  dedupeEmails,
  extractDomain,
  extractMessageIdList,
  foldSearchText,
  isOutgoingMessage,
  lowerCaseAddress,
  normalizeMailboxLabel,
  isSelfAddress,
  normalizeMessageId,
  normalizeSubjectForThread,
  parseEmailId,
  searchEquals,
  searchIncludes,
  searchKey,
  searchNeedles,
  newestEmail,
  sortEmailsByNewest,
} from "../utils/helpers.js";
import { addDays, isInRange, localDay, parseDateRange, startOfDay } from "../utils/dates.js";
import { logger, type Logger } from "../utils/logger.js";

interface IndexedFolderState {
  path: string;
  messages?: number;
  unseen?: number;
  specialUse?: string;
  lastIndexedAt?: string;
  lastIndexedCount?: number;
}

interface LegacyLocalIndexFile {
  version: number;
  ownerEmail?: string;
  updatedAt?: string;
  folders: FolderInfo[];
  indexedFolders: Record<string, IndexedFolderState>;
  messages: Record<string, EmailSummary>;
}

interface SnapshotData {
  ownerEmail?: string;
  updatedAt?: string;
  folders: FolderInfo[];
  indexedFolders: IndexedFolderState[];
  syncCheckpoints: MailboxSyncCheckpoint[];
  messages: EmailSummary[];
}

type MessageRow = {
  email_id: string;
  folder: string;
  uid: number;
  seq: number;
  message_id: string | null;
  in_reply_to: string | null;
  references_json: string | null;
  thread_id: string | null;
  subject: string;
  from_json: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  date: string | null;
  internal_date: string | null;
  is_read: number;
  is_starred: number;
  flags_json: string;
  size: number | null;
  preview: string | null;
  has_attachments: number;
  attachments_json: string;
  attachment_text: string | null;
  labels_json: string;
  is_automated: number | null;
  security_level: EmailSummary["securityLevel"] | null;
  delivered_to: string | null;
};

const DB_SCHEMA_VERSION = 3;

// Version of what the full-text index stores. 2 = every column holds the text's searchKey (folded,
// with Müller also as "mueller"), so ł, ß, ø and the Mueller spelling are found. Bumping it makes the
// next open rebuild the index from the messages table, once.
const FTS_KEY_VERSION = "2";
const STALE_THRESHOLD_MINUTES = 60;

function indexAgeMinutes(updatedAt: string | undefined): number | undefined {
  return updatedAt ? Math.max(0, Math.round((Date.now() - new Date(updatedAt).getTime()) / 60_000)) : undefined;
}

function isIndexStale(ageMinutes: number | undefined): boolean {
  return typeof ageMinutes === "number" ? ageMinutes > STALE_THRESHOLD_MINUTES : true;
}
const DEFAULT_SNAPSHOT_LIMIT = 5000;
// Results older than this carry `stale:true` plus a warning. Deliberately much lower than
// STALE_THRESHOLD_MINUTES (which gates a full auto-refresh): the background sync runs every
// few minutes, so an index that has not synced for 15 minutes means sync is failing or off.
const STALE_WARNING_MINUTES = 15;

// Per-thread payload caps for list responses. A thread built by buildThreads() carries every
// message (full MailboxMessage objects) plus every participant and message id; spreading it
// into an actionable/digest/follow-up row made 50 threads exceed 800K characters. Field names
// stay stable — only their size is bounded, and counts (messageCount) remain exact.
export const THREAD_MAX_PARTICIPANTS = 10;
export const THREAD_MAX_MESSAGE_IDS = 10;
export const THREAD_MAX_LABELS = 20;
export const THREAD_MAX_LATEST_FROM = 5;
export const THREAD_PREVIEW_MAX_CHARS = 240;

export function shapeThreadForList<T extends { participants?: unknown[]; messageIds?: string[]; normalizedLabels?: string[]; latestFrom?: unknown[]; latestPreview?: string }>(
  thread: T & { messages?: unknown },
): Omit<T, "messages"> & {
  participantsTruncated?: true;
  messageIdsTruncated?: true;
  labelsTruncated?: true;
} {
  const { messages: _messages, ...rest } = thread;
  const out: Record<string, unknown> = { ...rest };
  if (Array.isArray(rest.participants) && rest.participants.length > THREAD_MAX_PARTICIPANTS) {
    out.participants = rest.participants.slice(0, THREAD_MAX_PARTICIPANTS);
    out.participantsTruncated = true;
  }
  if (Array.isArray(rest.messageIds) && rest.messageIds.length > THREAD_MAX_MESSAGE_IDS) {
    // Newest messages are the ones a caller acts on; buildThreads orders oldest -> newest.
    out.messageIds = rest.messageIds.slice(-THREAD_MAX_MESSAGE_IDS);
    out.messageIdsTruncated = true;
  }
  if (Array.isArray(rest.normalizedLabels) && rest.normalizedLabels.length > THREAD_MAX_LABELS) {
    out.normalizedLabels = rest.normalizedLabels.slice(0, THREAD_MAX_LABELS);
    out.labelsTruncated = true;
  }
  if (Array.isArray(rest.latestFrom) && rest.latestFrom.length > THREAD_MAX_LATEST_FROM) {
    out.latestFrom = rest.latestFrom.slice(0, THREAD_MAX_LATEST_FROM);
  }
  if (typeof rest.latestPreview === "string" && rest.latestPreview.length > THREAD_PREVIEW_MAX_CHARS) {
    out.latestPreview = `${rest.latestPreview.slice(0, THREAD_PREVIEW_MAX_CHARS)}…`;
  }
  return out as never;
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

// Every searched column has a precomputed searchKey twin in message_keys, a table of only those keys
// (written with the row, see writeKeys). A filter is a plain LIKE over that small table instead of a
// JavaScript call per row, and it does not have to read the wide messages rows (bodies, attachments).
const KEY_COLUMN: Record<string, string> = {
  subject: "subject_key",
  preview: "preview_key",
  from_json: "from_key",
  to_json: "to_key",
  cc_json: "cc_key",
  bcc_json: "bcc_key",
  labels_json: "labels_key",
  folder: "folder_key",
};
// Version of what message_keys stores; bump when searchKey changes so the table is rebuilt once.
const MESSAGE_KEY_VERSION = "1";

// 1 = message_fts_rows holds the messages_fts rowid of every row an older version wrote.
const FTS_ROW_MAP_VERSION = "1";
// 1 = rows of an earlier UIDVALIDITY generation that older versions could leave behind have been removed.
const GENERATION_CHECK_VERSION = "1";

// How far background automation (new-mail handlers) has got in a folder. Kept apart from sync_state, which
// every index refresh advances, so mail that a search indexed first is still fetched with its headers.
export type AutomationCheckpoint = Pick<MailboxSyncCheckpoint, "uidValidity" | "uidNext" | "total" | "highestUid" | "incrementalResumeUid">;

// How long a change is kept for a sync that is still running. One that takes longer may bring an old state back until
// the next sync.
const RECENT_CHANGE_MS = 60 * 60 * 1000;

// The UIDVALIDITY an index row was stored under, when its id carries one.
function idGeneration(emailId: string): string | undefined {
  try {
    return parseEmailId(emailId).uidValidity;
  } catch {
    return undefined;
  }
}

// The longer text kept for search (message_bodies, see PROTONMAIL_INDEX_BODY_CHARS), for the messages of one search. Beside
// the summary and not on it, so that it is matched against the query but never reaches a tool's answer.
const indexedBodies = new WeakMap<EmailSummary, string>();

// WHERE fragment: any of `columns` contains `needle`, ignoring case, accents and spelling variants
// (Müller/Mueller, see searchKey).
function foldedLike(columns: string[], needle: string): { sql: string; params: string[] } {
  const forms = searchNeedles(needle);
  if (forms.length === 0) return { sql: "(0)", params: [] }; // nothing searchable in the term: matches nothing
  const parts: string[] = [];
  const params: string[] = [];
  for (const form of forms) {
    for (const column of columns) {
      const key = KEY_COLUMN[column];
      if (!key) throw new Error(`No search key column for ${column}`);
      parts.push(`${key} LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(form)}%`);
    }
  }
  return { sql: `email_id IN (SELECT email_id FROM message_keys WHERE ${parts.join(" OR ")})`, params };
}

// canonicalMessageKey -> thread key, and thread key -> the canonical keys of its messages (see loadThreadMap).
interface ThreadMap {
  keyByMessage: Map<string, string>;
  messagesByKey: Map<string, string[]>;
  emailIdsByMessage: Map<string, string[]>;
}

interface SnapshotLoadOptions {
  limit?: number;
  offset?: number;
  folder?: string;
  label?: string;
  isRead?: boolean;
  since?: string;
}

type ParsedSearchQuery = {
  residualTerms: string[];
  senderDomain?: string;
  label?: string;
  from?: string;
  to?: string;
  subject?: string;
};

export function parseSearchQuery(query?: string): ParsedSearchQuery {
  const parsed: ParsedSearchQuery = { residualTerms: [] };

  for (const rawToken of query?.trim().split(/\s+/) ?? []) {
    const separator = rawToken.indexOf(":");
    if (separator <= 0) {
      parsed.residualTerms.push(rawToken);
      continue;
    }

    const key = rawToken.slice(0, separator).toLowerCase();
    const value = rawToken.slice(separator + 1).trim();
    if (!value) {
      continue;
    }

    switch (key) {
      case "domain":
      case "fromdomain":
        parsed.senderDomain = value.toLowerCase();
        break;
      case "label":
        parsed.label = value;
        break;
      case "from":
        parsed.from = value;
        break;
      case "to":
        parsed.to = value;
        break;
      case "subject":
        parsed.subject = value;
        break;
      default:
        parsed.residualTerms.push(rawToken);
        break;
    }
  }

  return parsed;
}

function matchesIndexedSearch(email: EmailSummary, filters: SearchEmailsInput): boolean {
  const parsedQuery = parseSearchQuery(filters.query);
  const normalizedFilters: SearchEmailsInput = {
    ...filters,
    query: parsedQuery.residualTerms.join(" ") || undefined,
    senderDomain: (filters.senderDomain || parsedQuery.senderDomain)?.toLowerCase(),
    label: filters.label || parsedQuery.label,
    from: filters.from || parsedQuery.from,
    to: filters.to || parsedQuery.to,
    subject: filters.subject || parsedQuery.subject,
  };

  if (normalizedFilters.folder && email.folder !== normalizedFilters.folder) {
    return false;
  }

  if (normalizedFilters.label) {
    const wanted = normalizedFilters.label;
    const folderMatch = searchEquals(normalizeMailboxLabel(email.folder) ?? "", wanted);
    const labelMatch = email.labels.some((label) => searchEquals(normalizeMailboxLabel(label) ?? "", wanted));
    if (!folderMatch && !labelMatch) {
      return false;
    }
  }

  if (normalizedFilters.threadId && email.threadId !== normalizedFilters.threadId) {
    return false;
  }

  // Was accepted and documented by search_indexed_emails's schema
  // ("Normalized mailbox role like Inbox, Sent, Archive, or Trash") but
  // never actually checked here — every call silently ignored it and
  // returned matches from any folder. The live-IMAP search_emails path
  // (matchesLocalSearchFilters in utils/helpers.ts) already implements this
  // correctly; mirrored here.
  if (normalizedFilters.mailboxRole) {
    const roleNeedle = normalizedFilters.mailboxRole.toLowerCase();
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

  if (
    typeof normalizedFilters.hasAttachment === "boolean" &&
    email.hasAttachments !== normalizedFilters.hasAttachment
  ) {
    return false;
  }

  if (normalizedFilters.attachmentName) {
    const attachmentNeedle = normalizedFilters.attachmentName;
    const match = email.attachments.some((attachment) =>
      searchIncludes(attachment.filename || "", attachmentNeedle),
    );
    if (!match) {
      return false;
    }
  }

  if (typeof normalizedFilters.isRead === "boolean" && email.isRead !== normalizedFilters.isRead) {
    return false;
  }

  if (typeof normalizedFilters.isStarred === "boolean" && email.isStarred !== normalizedFilters.isStarred) {
    return false;
  }

  const haystacks = [
    email.subject,
    email.preview ?? "",
    indexedBodies.get(email) ?? "",
    email.attachmentText ?? "",
    email.folder,
    email.labels.join(" "),
    ...email.from.map((value) => `${value.name ?? ""} ${value.address ?? ""}`),
    ...email.to.map((value) => `${value.name ?? ""} ${value.address ?? ""}`),
    ...email.cc.map((value) => `${value.name ?? ""} ${value.address ?? ""}`),
  ].join("\n");
  const haystackKey = searchKey(haystacks);

  // searchFtsIds() ANDs every whitespace-separated query token as its own quoted FTS5 term
  // (so "invoice payment" matches a preview like "payment for the invoice is overdue"), but
  // this post-filter used to require the ENTIRE joined query as one literal substring —
  // rejecting anything FTS already matched whose words were merely out of order or separated
  // by other words. Match FTS's own AND-of-terms semantics instead of a single-phrase substring.
  if (normalizedFilters.query) {
    const terms = normalizedFilters.query.split(/\s+/).filter(Boolean);
    if (terms.length > 0 && !terms.every((term) => searchNeedles(term).some((form) => haystackKey.includes(form)))) {
      return false;
    }
  }

  if (
    normalizedFilters.subject &&
    !searchIncludes(email.subject, normalizedFilters.subject)
  ) {
    return false;
  }

  if (normalizedFilters.from) {
    const fromNeedle = normalizedFilters.from;
    const match = email.from.some((value) =>
      searchIncludes(`${value.name ?? ""} ${value.address ?? ""}`, fromNeedle),
    );
    if (!match) {
      return false;
    }
  }

  if (normalizedFilters.to) {
    const toNeedle = normalizedFilters.to;
    const recipients = [...email.to, ...email.cc, ...email.bcc];
    const match = recipients.some((value) =>
      searchIncludes(`${value.name ?? ""} ${value.address ?? ""}`, toNeedle),
    );
    if (!match) {
      return false;
    }
  }

  if (normalizedFilters.senderDomain) {
    const match = email.from.some(
      (value) => extractDomain(value.address || "") === normalizedFilters.senderDomain,
    );
    if (!match) {
      return false;
    }
  }

  const emailDate = email.internalDate || email.date;
  if (emailDate && !isInRange(emailDate, parseDateRange(normalizedFilters.dateFrom, normalizedFilters.dateTo))) {
    return false;
  }

  return true;
}

function canonicalMessageKey(email: EmailSummary): string {
  const messageId = normalizeMessageId(email.messageId);
  if (messageId) {
    return messageId;
  }

  const fromAddress = lowerCaseAddress(email.from[0]?.address) || "unknown";
  const dateBucket = email.internalDate || email.date || String(email.uid);
  return `${normalizeSubjectForThread(email.subject).toLowerCase()}::${fromAddress}::${dateBucket}`;
}

function threadKeyForEmail(email: EmailSummary): string {
  if (email.threadId?.trim()) {
    return `imap:${email.threadId.trim()}`;
  }
  return fallbackThreadKey(email);
}

function specialUseToRole(specialUse?: string, folderPath?: string): string {
  switch (specialUse) {
    case "\\Inbox":
      return "inbox";
    case "\\Sent":
      return "sent";
    case "\\Drafts":
      return "drafts";
    case "\\Trash":
      return "trash";
    case "\\Archive":
      return "archive";
    case "\\Junk":
      return "spam";
    default:
      return normalizeMailboxLabel(folderPath)?.toLowerCase() || "folder";
  }
}

function friendlySpecialUse(specialUse?: string): string | undefined {
  return normalizeMailboxLabel(specialUse?.replace(/^\\/, ""));
}

function normalizedMailboxLabelsFor(email: EmailSummary, folder?: FolderInfo): string[] {
  const labels = new Set<string>();

  const add = (value?: string) => {
    const normalized = normalizeMailboxLabel(value);
    if (normalized) {
      labels.add(normalized);
    }
  };

  add(email.folder);
  for (const label of email.labels) {
    add(label);
  }
  add(folder?.specialUse?.replace(/^\\/, ""));

  const pathParts = email.folder.split("/");
  if (pathParts.length > 1) {
    add(pathParts[pathParts.length - 1]);
  }

  return [...labels].sort((left, right) => left.localeCompare(right));
}

function locationScore(location: { email: EmailSummary; folder?: FolderInfo }): number {
  const specialUse = location.folder?.specialUse;
  let score = 0;

  switch (specialUse) {
    case "\\Inbox":
      score += 100;
      break;
    case "\\Sent":
      score += 80;
      break;
    case "\\Drafts":
      score += 70;
      break;
    case "\\Archive":
      score += 50;
      break;
    case "\\Trash":
      score += 10;
      break;
    default:
      score += 40;
      break;
  }

  if (!location.email.isRead) {
    score += 3;
  }
  if (location.email.hasAttachments) {
    score += 1;
  }
  if (location.email.isStarred) {
    score += 2;
  }

  return score;
}

export function summarizeThread(id: string, sortedMessages: MailboxMessage[]): ThreadSummary {
  const latest = newestEmail(sortedMessages);
  const normalizedLabels = new Set<string>();
  for (const message of sortedMessages) {
    for (const label of message.normalizedLabels) {
      normalizedLabels.add(label);
    }
  }

  return {
    id,
    subject: latest ? normalizeSubjectForThread(latest.subject) : "(no subject)",
    messageCount: sortedMessages.length,
    unreadCount: sortedMessages.filter((message) => !message.isRead).length,
    latestDate: latest?.internalDate || latest?.date,
    participants: uniqueParticipants(sortedMessages),
    normalizedLabels: [...normalizedLabels].sort((left, right) => left.localeCompare(right)),
    messageIds: sortedMessages.map((message) => message.primaryEmailId),
  };
}

function uniqueParticipants(messages: EmailSummary[]): MailboxMessage["from"] {
  const seen = new Set<string>();
  const participants: MailboxMessage["from"] = [];

  for (const message of messages) {
    for (const address of [...message.from, ...message.to, ...message.cc]) {
      // An RFC 3501/5322 group marker (e.g. "Undisclosed-Recipients:;", or a
      // named group's start entry) has a real display name but no address at
      // all — imapflow's envelope parser keeps it as-is with address:"".
      // Falling back to the name as the dedup key kept these fabricated,
      // no-address "contacts" in the participant list as if they were real
      // people. A group marker isn't a participant; skip anything with no
      // real address instead of keying on its name.
      const key = lowerCaseAddress(address.address);
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      participants.push(address);
    }
  }

  return participants;
}

// ponytail: the upgrade path has been taken — messages.is_automated now stores the real
// List-Unsubscribe/List-Id/Precedence/Auto-Submitted verdict captured at index time
// (EmailSummary.isAutomated), and it wins whenever present. This local-part heuristic is kept
// only as the fallback for rows indexed before that column existed (is_automated NULL), which
// stay on the heuristic until a full re-sync backfills them. It proved too coarse live: it cut
// "pending on you" from 49,026 to 38,532 of ~57k threads, but transactional senders like an
// order-confirmation address with no no-reply marker are invisible to it.
const AUTOMATED_SENDER_PATTERN =
  /(^|[._-])(no-?reply|donotreply|do-not-reply|notification|powiadomien|mailer-daemon|postmaster|bounce)/i;

function isLikelyAutomatedSender(message: Pick<EmailSummary, "from" | "isAutomated">): boolean {
  if (message.isAutomated !== undefined) {
    return message.isAutomated;
  }
  return message.from.some((address) => AUTOMATED_SENDER_PATTERN.test(address.address ?? ""));
}

// What the follow-up and digest rankings need to know about a thread, without its messages.
interface ThreadStat {
  key: string;
  latestDate?: string;
  unreadCount: number;
  pendingOn: ActionableThreadSummary["pendingOn"];
  isStarred: boolean;
  hasAttachments: boolean;
}

function actionableScore(stat: Pick<ThreadStat, "latestDate" | "unreadCount" | "pendingOn" | "isStarred" | "hasAttachments">): number {
  let score = 0;
  score += stat.unreadCount * 10;
  if (stat.pendingOn === "you") {
    score += 8;
  }
  if (stat.isStarred) {
    score += 4;
  }
  if (stat.hasAttachments) {
    score += 2;
  }

  const latestTime = new Date(stat.latestDate || 0).getTime();
  if (latestTime > 0) {
    const ageHours = (Date.now() - latestTime) / (60 * 60 * 1000);
    if (ageHours > 24) {
      score += 3;
    } else if (ageHours > 4) {
      score += 1;
    }
  }

  return score;
}

function pendingOnForThread(thread: ThreadDetail, ownerEmail?: string): ActionableThreadSummary["pendingOn"] {
  const latestMessage = thread.messages[thread.messages.length - 1];
  const latestIsOutgoing = latestMessage ? isOutgoingMessage(latestMessage, ownerEmail) : false;
  return latestMessage
    ? latestIsOutgoing
      ? "them"
      : isLikelyAutomatedSender(latestMessage)
        ? "unknown"
        : "you"
    : "unknown";
}

function actionableThreadScore(
  thread: ThreadDetail,
  ownerEmail?: string,
): {
  pendingOn: ActionableThreadSummary["pendingOn"];
  score: number;
} {
  const latestMessage = thread.messages[thread.messages.length - 1];
  const pendingOn = pendingOnForThread(thread, ownerEmail);
  const score = actionableScore({
    latestDate: thread.latestDate,
    unreadCount: thread.unreadCount,
    pendingOn,
    isStarred: Boolean(latestMessage?.isStarred),
    hasAttachments: Boolean(latestMessage?.hasAttachments),
  });
  return { pendingOn, score };
}

// A thread with the fields the actionable lists add on top of it.
function toActionableSummary(thread: ThreadDetail, ownerEmail?: string): ActionableThreadSummary {
  const latestMessage = thread.messages[thread.messages.length - 1];
  const { pendingOn, score } = actionableThreadScore(thread, ownerEmail);
  return {
    ...thread,
    latestEmailId: latestMessage?.primaryEmailId,
    latestPreview: latestMessage?.preview,
    latestFrom: latestMessage?.from ?? [],
    latestIsRead: latestMessage?.isRead ?? true,
    latestIsStarred: latestMessage?.isStarred ?? false,
    latestHasAttachments: latestMessage?.hasAttachments ?? false,
    pendingOn,
    score,
  } satisfies ActionableThreadSummary;
}

function safeJsonParse<T>(value: string | null, fallback: T): T {
  if (!value) {
    return fallback;
  }

  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

// A JSON column that holds valid JSON of the wrong shape (null, {}, a number) must read as an empty
// list, not as a value that makes every later `[...x]` or `.map` throw.
function safeJsonArray<T>(value: string | null): T[] {
  const parsed = safeJsonParse<unknown>(value, []);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

// The six searchable columns of messages_fts, in table order after email_id, as their searchKey.
function ftsColumns(email: EmailSummary, preview: string, attachmentText: string | undefined): string[] {
  const parts = emailToSearchParts({ ...email, attachmentText });
  return [email.subject, preview, email.folder, parts.labels, parts.participants, parts.attachmentNames].map(searchKey);
}

function emailToSearchParts(email: EmailSummary): {
  labels: string;
  participants: string;
  attachmentNames: string;
} {
  return {
    labels: [normalizeMailboxLabel(email.folder) || email.folder, ...email.labels.map((label) => normalizeMailboxLabel(label) || label)].join(" "),
    participants: [...email.from, ...email.to, ...email.cc, ...email.bcc]
      .map((value) => `${value.name ?? ""} ${value.address ?? ""} ${extractDomain(value.address || "") ?? ""}`.trim())
      .join(" "),
    attachmentNames: [
      ...email.attachments.map((attachment) => attachment.filename || ""),
      ...email.attachments.map((attachment) => attachment.kind || ""),
      email.attachmentText || "",
    ]
      .join(" ")
      .trim(),
  };
}

function participantThreadSignature(message: EmailSummary, ownerEmail?: string): string {
  const owner = lowerCaseAddress(ownerEmail);
  const addresses = [...message.from, ...message.to, ...message.cc]
    .map((entry) => lowerCaseAddress(entry.address))
    .filter((entry): entry is string => Boolean(entry));
  const counterparties = owner ? addresses.filter((entry) => entry !== owner) : addresses;
  const signatureSource = counterparties.length > 0 ? counterparties : addresses;
  const signature = [...new Set(signatureSource)].sort().slice(0, 4).join("|");
  return signature || "unknown";
}

function fallbackThreadKey(message: EmailSummary, ownerEmail?: string): string {
  return `subject:${normalizeSubjectForThread(message.subject).toLowerCase()}::${participantThreadSignature(
    message,
    ownerEmail,
  )}`;
}

function searchRelevanceScore(email: EmailSummary, filters: SearchEmailsInput): number {
  const parsedQuery = parseSearchQuery(filters.query);
  const residual = parsedQuery.residualTerms.join(" ");
  const fullParticipants = [...email.from, ...email.to, ...email.cc, ...email.bcc]
    .map((value) => `${value.name ?? ""} ${value.address ?? ""}`.trim())
    .join("\n");
  let score = 0;

  if (residual) {
    if (searchIncludes(email.subject, residual)) score += 12;
    if (searchIncludes(email.preview || "", residual)) score += 8;
    if (searchIncludes(email.attachmentText || "", residual)) score += 5;
    if (searchIncludes(fullParticipants, residual)) score += 6;
  }
  if ((filters.senderDomain || parsedQuery.senderDomain) && email.from.some((entry) => extractDomain(entry.address || "") === (filters.senderDomain || parsedQuery.senderDomain))) {
    score += 4;
  }
  if (email.hasAttachments) score += 1;
  if (!email.isRead) score += 2;
  if (email.isStarred) score += 2;

  const timestamp = new Date(email.internalDate || email.date || 0).getTime();
  if (timestamp > 0) {
    const ageHours = Math.max(0, (Date.now() - timestamp) / (60 * 60 * 1000));
    score += Math.max(0, 3 - ageHours / 48);
  }

  return score;
}

export class LocalIndexService {
  private readonly dbPath: string;
  private readonly legacyIndexPath: string;
  // Changes on every clear(), by any process sharing the data directory: a refresh or embedding build that
  // started before it must not write its mail back.
  private readonly generationPath: string;
  private openGeneration = "";
  private db?: Database.Database;
  private initialized = false;
  // Serializes this instance's own recordSnapshot DB writes against each
  // other: recordSnapshot is called from BackgroundSyncService.runNow()
  // (which already serializes ITS OWN concurrent calls via activeRun) and,
  // separately, from the manual sync_emails MCP tool with no lock between
  // the two call sites. Each queued call awaits the previous one's promise
  // before running, so applySnapshot transactions never interleave and the
  // last one to commit is the last one to have STARTED its write, not
  // whichever happened to finish first. This does NOT prevent staleness
  // from the async network fetch (collectEmailsForIndex) that happens in
  // the caller BEFORE recordSnapshot is invoked — two fetches can still
  // race, and a fetch that started earlier can still queue its write after
  // a fetch that started later and already committed fresher data. This
  // lock only makes the DB-write ordering deterministic, not the data current.
  private snapshotQueue: Promise<unknown> = Promise.resolve();
  // Which thread every message belongs to, for the whole index. Computing it means reading every message,
  // so it is kept until the index changes: by this process (writeVersion) or by another one sharing the file
  // (SQLite's data_version).
  private writeVersion = 0;
  // What this process changed on the server lately. A sync that read a folder before such a change may be recorded
  // after it; applySnapshot then applies the change once more.
  private recentChanges: Array<{ at: number; change: MailboxChange }> = [];
  private threadMapCache?: { version: string; map: ThreadMap; stats?: ThreadStat[] };

  constructor(
    private readonly config: ProtonMailConfig,
    private readonly log: Logger = logger,
  ) {
    this.dbPath = join(this.config.dataDir, "mail-index.sqlite");
    this.legacyIndexPath = join(this.config.dataDir, "mail-index.json");
    this.generationPath = join(this.config.dataDir, "mail-index.generation");
  }

  /** Read before fetching mail, and pass to recordSnapshot so a clear() in between discards the write. */
  getGeneration(): string {
    let fd: number | undefined;
    try {
      // Without O_NONBLOCK a FIFO in this place would block forever.
      fd = openSync(this.generationPath, constants.O_RDONLY | constants.O_NONBLOCK);
      return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : "";
    } catch {
      return "";
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  async getAutomationCheckpoints(): Promise<Record<string, AutomationCheckpoint>> {
    return this.readAutomationCheckpoints(await this.ensureDb());
  }

  async recordAutomationCheckpoints(checkpoints: MailboxSyncCheckpoint[], generation?: string): Promise<void> {
    const run = this.snapshotQueue.then(async () => {
      const db = await this.ensureDb();
      if (generation !== undefined && generation !== this.getGeneration()) return;
      db.transaction(() => {
        const stored = this.readAutomationCheckpoints(db);
        for (const { folder, uidValidity, uidNext, total, highestUid, incrementalResumeUid } of checkpoints) {
          stored[folder] = { uidValidity, uidNext, total, highestUid, incrementalResumeUid };
        }
        db.prepare(`INSERT INTO metadata (key, value) VALUES ('automationCheckpoints', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(JSON.stringify(stored));
      })();
    });
    this.snapshotQueue = run.catch(() => undefined);
    return run;
  }

  private readAutomationCheckpoints(db: Database.Database): Record<string, AutomationCheckpoint> {
    const row = db.prepare(`SELECT value FROM metadata WHERE key = 'automationCheckpoints'`).get() as { value: string } | undefined;
    return safeJsonParse<Record<string, AutomationCheckpoint>>(row?.value ?? null, {});
  }

  async recordSnapshot(input: {
    folders: FolderInfo[];
    // True only when `folders` is the complete, unfiltered folder list (as
    // collectEmailsForIndex always provides — see applySnapshot's comment).
    // Defaults to false so a caller seeding/merging a deliberately partial
    // folders array (most callers in tests) never risks pruning folders it
    // simply didn't mention this round.
    folderListComplete?: boolean;
    emails: EmailSummary[];
    syncedAt: string;
    folderStats: Array<MailboxSyncCheckpoint>;
    // getGeneration() from before the mail was fetched.
    generation?: string;
  }): Promise<LocalIndexStatus> {
    const run = this.snapshotQueue.then(async () => {
      const db = await this.ensureDb();
      if (input.generation !== undefined && input.generation !== this.getGeneration()) {
        this.log.info("Dropped a refresh that started before the index was cleared", "LocalIndexService");
        return this.getStatus();
      }
      const ownerEmail = lowerCaseAddress(this.config.smtp.username);
      this.applySnapshot(db, input, ownerEmail, input.folderStats.some((entry) => entry.strategy === "full"));
      return this.getStatus();
    });
    // Keep chaining even if this call rejects, so a failed snapshot doesn't
    // wedge the queue for every call queued after it; the caller still sees
    // the original rejection via the returned/awaited `run` promise.
    this.snapshotQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Brings the index in line with a change this server made on the mailbox. Never rejects: the change itself is done,
   * and a later sync corrects what could not be written.
   */
  async recordMailboxChange(change: MailboxChange): Promise<void> {
    const at = Date.now();
    this.recentChanges = this.recentChanges.filter((entry) => at - entry.at < RECENT_CHANGE_MS);
    this.recentChanges.push({ at, change });
    const run = this.snapshotQueue
      .then(async () => {
        // No index yet: nothing to correct, and no reason to create one.
        if (this.db || existsSync(this.dbPath)) this.applyMailboxChange(await this.ensureDb(), change);
      })
      .catch((error) => this.log.warn("A mailbox change could not be written to the local index", "LocalIndexService", error));
    this.snapshotQueue = run;
    return run;
  }

  private applyMailboxChange(db: Database.Database, { folder, uidValidity, flags = [], removed = [], movedTo }: MailboxChange): void {
    // Rows that still have an id without UIDVALIDITY are left to the next sync: nothing says which message they mean.
    const idOf = (uid: number) => createEmailId(folder, uid, uidValidity);
    const setFlags = db.prepare(`UPDATE messages SET is_read = ?, is_starred = ?, flags_json = ? WHERE email_id = ?`);
    const findRow = db.prepare(`SELECT * FROM messages WHERE email_id = ?`);
    const readBody = db.prepare(`SELECT body FROM message_bodies WHERE email_id = ?`);
    const exists = db.prepare(`SELECT 1 FROM messages WHERE email_id = ?`);
    const remove = db.prepare(`DELETE FROM messages WHERE email_id = ?`);
    db.transaction(() => {
      for (const { uid, flags: now } of flags) {
        setFlags.run(now.includes("\\Seen") ? 1 : 0, now.includes("\\Flagged") ? 1 : 0, JSON.stringify(now), idOf(uid));
      }
      // A moved message keeps its row only in a folder that syncs have read: nothing would ever correct it elsewhere.
      const target = movedTo && (db.prepare(`SELECT uid_validity FROM sync_state WHERE folder = ?`).get(movedTo.folder) as { uid_validity: string | null } | undefined);
      const followed = movedTo?.uidValidity !== undefined && target?.uid_validity === movedTo.uidValidity;
      const moved: EmailSummary[] = [];
      for (const uid of removed) {
        const newUid = followed ? movedTo.uids?.get(uid) : undefined;
        const row = newUid === undefined ? undefined : (findRow.get(idOf(uid)) as MessageRow | undefined);
        if (row && movedTo && newUid !== undefined) {
          const id = createEmailId(movedTo.folder, newUid, movedTo.uidValidity);
          const indexText = (readBody.get(row.email_id) as { body: string } | undefined)?.body;
          if (!exists.get(id)) moved.push({ ...this.rowToEmailSummary(row), id, folder: movedTo.folder, uid: newUid, indexText });
        }
        remove.run(idOf(uid));
      }
      // Written like synced mail, without claiming that a sync took place.
      if (moved.length > 0) {
        this.applySnapshot(db, { folders: [], folderStats: [], emails: moved, syncedAt: this.readLastSyncAt(db) ?? "" }, lowerCaseAddress(this.config.smtp.username));
      }
    }).immediate();
    this.writeVersion += 1;
    this.threadMapCache = undefined;
  }

  // Messages per day for the last `days` days, counted in SQL over the whole index: one point per day (zero
  // filled, oldest first), a message that is in several folders counted once. The analytics tools used to count
  // from a sample of the newest few thousand messages, which cut the older days short without saying so.
  async getDailyVolume(days: number): Promise<VolumeTrendPoint[]> {
    const db = await this.ensureDb();
    const points = new Map<string, VolumeTrendPoint>();
    const today = localDay(Date.now());
    for (let index = days - 1; index >= 0; index -= 1) {
      const key = addDays(today, -index);
      points.set(key, { date: key, count: 0, unreadCount: 0, starredCount: 0, attachmentCount: 0 });
    }
    const earliest = [...points.keys()][0];
    // Bucketed here, not by SQL's date(): the local day has to be the same one the rest of the program computes.
    const rows = db
      .prepare(
        `SELECT COALESCE(internal_date, date) AS at, is_read, is_starred, has_attachments
           FROM messages
          WHERE rowid IN (
                  SELECT MIN(rowid) FROM messages
                   WHERE COALESCE(internal_date, date) >= ?
                   GROUP BY COALESCE(message_id, email_id))`,
      )
      .iterate(startOfDay(earliest).toISOString()) as IterableIterator<{ at: string; is_read: number; is_starred: number; has_attachments: number }>;
    for (const row of rows) {
      const at = Date.parse(row.at);
      const point = Number.isNaN(at) ? undefined : points.get(localDay(at));
      if (!point) continue;
      point.count += 1;
      point.unreadCount += row.is_read === 0 ? 1 : 0;
      point.starredCount += row.is_starred === 1 ? 1 : 0;
      point.attachmentCount += row.has_attachments === 1 ? 1 : 0;
    }
    return [...points.values()];
  }

  // Just what the refresh-before-search check needs: whether the index has any messages and whether it
  // is older than the stale threshold. getStatus() also builds every thread and label from up to 5000
  // messages (about 170 ms on a 57,000-message index), which this check ran before every search.
  async getFreshness(): Promise<{ storedMessageCount: number; isStale: boolean }> {
    const db = await this.ensureDb();
    const { updatedAt } = this.loadFoldersAndMetadata(db);
    const storedMessageCount = Number((db.prepare(`SELECT COUNT(*) AS count FROM messages`).get() as { count: number }).count);
    return { storedMessageCount, isStale: isIndexStale(indexAgeMinutes(updatedAt)) };
  }

  async getStatus(): Promise<LocalIndexStatus> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);
    const counts = await this.realMessageCounts();
    // threadCount/labelCount (below, via toStatus -> buildThreads/buildMailboxMessages)
    // genuinely need message content — thread grouping via thread_id/References/In-Reply-To
    // and per-message label normalization aren't derivable from folders/sync_state alone.
    // Reuse the same deliberately-capped message query loadSnapshot() uses elsewhere for
    // this; every other field above is now sourced without touching the messages table.
    const messages = this.loadMessages(db, {});
    const snapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages };
    return this.toStatus(snapshot, counts);
  }

  // loadSnapshot() caps snapshot.messages at DEFAULT_SNAPSHOT_LIMIT (5000) —
  // deliberately, so thread/status builders never materialize the whole
  // mailbox at once. But toStatus() used to derive storedMessageCount and
  // dedupedMessageCount from that same capped array, so both silently
  // plateaued at 5000 forever regardless of how much was actually indexed.
  // Found live: after syncing Archive, get_index_status still reported
  // storedMessageCount:5000 while run_doctor's runIntegrityCheck (a real
  // SELECT COUNT(*)) showed 34507 real rows — the exact field documented
  // for "verify the index is fresh and complete" was lying about progress.
  // Query the real counts directly instead; cheap indexed COUNT(*)s, no
  // need to touch the deliberate thread/label-building cap above.
  private async realMessageCounts(): Promise<{ storedMessageCount: number; dedupedMessageCount: number; byFolder: Map<string, number> }> {
    const db = await this.ensureDb();
    const byFolder = new Map(
      (db.prepare(`SELECT folder, COUNT(*) AS count FROM messages GROUP BY folder`).all() as Array<{ folder: string; count: number }>).map(
        (row) => [row.folder, Number(row.count)],
      ),
    );
    const storedMessageCount = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM messages`).get() as { count: number }).count,
    );
    const dedupedMessageCount = Number(
      (
        db
          .prepare(`SELECT COUNT(DISTINCT COALESCE(message_id, email_id)) AS count FROM messages`)
          .get() as { count: number }
      ).count,
    );
    return { storedMessageCount, dedupedMessageCount, byFolder };
  }

  async hasSentTo(ownAddresses: string[], address: string, since?: string): Promise<boolean> {
    const db = await this.ensureDb();
    const owners = ownAddresses.map((owner) => owner.trim().toLowerCase());
    const recipient = address.trim().toLowerCase();
    if (!recipient || !owners.length) return false;
    // A folder listing alone (or an old snapshot outside the current sync set) cannot
    // rule out a reply. The autoresponder defers on lookup failure. Keep the undated
    // known-contact query independent of the current auto-sync configuration.
    if (since !== undefined) {
      const paths = (this.config.runtime?.autoSyncFolder ?? "INBOX,Sent").split(",").map(path => path.trim());
      // With periodic sync disabled, a manual sync can index Sent independently.
      const sent = db.prepare(`
        SELECT path FROM folders WHERE special_use = '\\Sent' AND last_indexed_at IS NOT NULL
      `).all() as Array<{ path: string }>;
      const indexed = sent.some(({ path }) => this.config.autoSync === false || paths.includes(path));
      if (!indexed) throw new Error("Cannot check for an existing reply without an indexed Sent folder in the auto-sync list.");
    }
    // The Sent folder and IMAP timestamp, not sender-controlled display names or the Date header.
    return Boolean(db.prepare(`
      SELECT 1 FROM messages m JOIN folders f ON m.folder = f.path
      WHERE f.special_use = '\\Sent'
        AND julianday(m.internal_date) BETWEEN julianday(?) AND julianday(?)
        AND json_array_length(m.from_json) = 1
        AND lower(trim(json_extract(m.from_json, '$[0].address'))) IN (SELECT value FROM json_each(?))
        AND EXISTS (
          SELECT 1 FROM json_each(m.to_json) WHERE lower(trim(json_extract(value, '$.address'))) = ?
          UNION ALL SELECT 1 FROM json_each(m.cc_json) WHERE lower(trim(json_extract(value, '$.address'))) = ?
          UNION ALL SELECT 1 FROM json_each(m.bcc_json) WHERE lower(trim(json_extract(value, '$.address'))) = ?
        )
      LIMIT 1
    `).get(since ?? "1970-01-01", new Date().toISOString(), JSON.stringify(owners), recipient, recipient, recipient));
  }

  async search(filters: SearchEmailsInput): Promise<{
    total: number;
    hasMore: boolean;
    emails: EmailSummary[];
    lastSyncAt?: string;
    indexFreshnessMinutes?: number;
    stale?: true;
    staleWarning?: string;
    warnings?: string[];
  }> {
    const parsedQuery = parseSearchQuery(filters.query);
    const normalizedFilters: SearchEmailsInput = {
      ...filters,
      query: parsedQuery.residualTerms.join(" ") || undefined,
      senderDomain: (filters.senderDomain || parsedQuery.senderDomain)?.toLowerCase(),
      label: filters.label || parsedQuery.label,
      from: filters.from || parsedQuery.from,
      to: filters.to || parsedQuery.to,
      subject: filters.subject || parsedQuery.subject,
    };
    const limit = normalizedFilters.limit ?? 50;
    const offset = 0;

    const unrestrictedThreadLookup =
      !normalizedFilters.folder && normalizedFilters.isRead === undefined && !normalizedFilters.dateFrom;
    if (normalizedFilters.threadId?.trim() && unrestrictedThreadLookup) {
      // No folder/read/date restriction: the thread is built from the whole index, as getThreadById does.
      const db = await this.ensureDb();
      const thread = this.loadThreadByKey(db, normalizedFilters.threadId);
      if (thread) {
        if (normalizedFilters.query) this.attachIndexedBodies(db, thread.messages);
        const threadMessages = sortEmailsByNewest(thread.messages).filter((email) =>
          matchesIndexedSearch(email, { ...normalizedFilters, threadId: undefined }),
        ).sort((left, right) => searchRelevanceScore(right, normalizedFilters) - searchRelevanceScore(left, normalizedFilters));
        const totalCount = threadMessages.length;
        return {
          total: totalCount,
          hasMore: totalCount > offset + limit,
          emails: threadMessages.slice(offset, offset + limit),
          ...this.indexFreshnessFields(this.readLastSyncAt(db)),
        };
      }
    } else if (normalizedFilters.threadId?.trim()) {
      const snapshot = await this.loadSnapshot({
        folder: normalizedFilters.folder,
        isRead: normalizedFilters.isRead,
        since: normalizedFilters.dateFrom,
        // Same DEFAULT_SNAPSHOT_LIMIT-cap bug already fixed in getThreadById(): this
        // snapshot fed straight into the thread lookup below, so a threadId whose
        // messages sat outside the newest 5000 (mailbox-wide) resolved fine via
        // getThreadById() but silently came back empty here. The folder/isRead/since
        // conditions above already scope the SQL query, so removing the cap doesn't
        // turn this into an unbounded "everything" read.
        limit: Number.MAX_SAFE_INTEGER,
      });
      const thread = (this.buildThreads(snapshot, true) as ThreadDetail[]).find(
        (entry) => entry.id === normalizedFilters.threadId,
      );
      if (thread) {
        const freshnessFields = this.indexFreshnessFields(snapshot.updatedAt);
        if (normalizedFilters.query) this.attachIndexedBodies(await this.ensureDb(), thread.messages);
        const threadMessages = sortEmailsByNewest(thread.messages).filter((email) =>
          matchesIndexedSearch(email, { ...normalizedFilters, threadId: undefined }),
        ).sort((left, right) => searchRelevanceScore(right, normalizedFilters) - searchRelevanceScore(left, normalizedFilters));
        const totalCount = threadMessages.length;
        return {
          total: totalCount,
          hasMore: totalCount > offset + limit,
          emails: threadMessages.slice(offset, offset + limit),
          ...freshnessFields,
        };
      }
    }

    const db = await this.ensureDb();
    const lastSyncAt = this.readLastSyncAt(db);
    const warnings: string[] = [];
    const emails = this.loadCandidateEmails(db, normalizedFilters, Math.max(limit * 10, 500), warnings);
    const matches = dedupeEmails(emails)
      .filter((email) => matchesIndexedSearch(email, normalizedFilters))
      .sort((left, right) => {
        const scoreDelta = searchRelevanceScore(right, normalizedFilters) - searchRelevanceScore(left, normalizedFilters);
        if (scoreDelta !== 0) {
          return scoreDelta;
        }
        return sortEmailsByNewest([left, right])[0] === left ? -1 : 1;
      });
    const totalCount = matches.length;
    const freshness = this.indexFreshnessFields(lastSyncAt);
    const staleWarning = freshness.stale
      ? `Index last synced ${freshness.indexFreshnessMinutes} minutes ago; messages received since may be missing. Run sync_emails or use search_emails for live results.`
      : !lastSyncAt
        ? "Index has never been synced; run sync_emails before relying on these results."
        : undefined;

    return {
      total: totalCount,
      hasMore: totalCount > offset + limit,
      emails: matches.slice(offset, offset + limit),
      ...freshness,
      ...(staleWarning ? { staleWarning } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // What the semantic index embeds, newest first, one entry per message (its copies in other folders share it). The
  // key is the one dedupeEmails uses: the Message-ID, or the email id of a message without one.
  async listEmbeddingSources(limit: number): Promise<Array<{ key: string; subject: string; from: EmailAddress[]; preview: string }>> {
    const db = await this.ensureDb();
    const sources = new Map<string, { key: string; subject: string; from: EmailAddress[]; preview: string }>();
    const rows = db
      .prepare(`SELECT email_id, message_id, subject, from_json, preview FROM messages ORDER BY COALESCE(internal_date, date) DESC, uid DESC`)
      .iterate() as IterableIterator<{ email_id: string; message_id: string | null; subject: string; from_json: string | null; preview: string | null }>;
    for (const row of rows) {
      const key = row.message_id || row.email_id;
      if (!sources.has(key)) sources.set(key, { key, subject: row.subject ?? "", from: safeJsonArray<EmailAddress>(row.from_json), preview: row.preview ?? "" });
      if (sources.size >= limit) break;
    }
    return [...sources.values()];
  }

  // The messages behind semantic-index keys, in the order given, keeping those the filters allow. Field shortcuts in
  // filters.query (from:, subject:...) count as filters; its other words do not, the vectors already matched them.
  async getEmailsByKeys(keys: string[], filters: SearchEmailsInput = {}): Promise<EmailSummary[]> {
    const db = await this.ensureDb();
    const parsed = parseSearchQuery(filters.query);
    const structural: SearchEmailsInput = {
      ...filters,
      query: undefined,
      senderDomain: (filters.senderDomain || parsed.senderDomain)?.toLowerCase(),
      label: filters.label || parsed.label,
      from: filters.from || parsed.from,
      to: filters.to || parsed.to,
      subject: filters.subject || parsed.subject,
    };
    const wanted = new Set(keys);
    const chosen = new Map<string, EmailSummary>();
    for (let start = 0; start < keys.length; start += 400) {
      const chunk = keys.slice(start, start + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM messages WHERE message_id IN (${placeholders}) OR email_id IN (${placeholders}) ORDER BY COALESCE(internal_date, date) DESC, uid DESC`)
        .all(...chunk, ...chunk) as MessageRow[];
      for (const row of rows) {
        const email = this.rowToEmailSummary(row);
        const key = email.messageId || email.id;
        if (wanted.has(key) && !chosen.has(key) && matchesIndexedSearch(email, structural)) chosen.set(key, email);
      }
    }
    return keys.flatMap((key) => chosen.get(key) ?? []);
  }

  async clear(): Promise<{ path: string; removed: boolean }> {
    // Unlike every other method here, clear() doesn't go through ensureDb()
    // (it deletes the db file rather than opening it), so it must run the
    // same account-identity guard itself — otherwise a mismatched account
    // could delete another account's entire index with no prior open ever
    // having checked identity. Must run before closeDb()/rm() below.
    await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);

    // Queued behind running snapshot writes, so none of them lands between the delete and the new generation.
    const run = this.snapshotQueue.then(async () => {
      await mkdir(this.config.dataDir, { recursive: true, mode: 0o700 });
      // Changed before the delete and again after it: nothing that read either earlier value may write.
      await writeFileAtomic(this.generationPath, randomUUID());
      this.closeDb();
      let removed = false;

      // The semantic sidecar holds vectors of mail text: derived data that must not outlive the index. The
      // WAL holds mail too when another process still has the database open.
      for (const path of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`, this.legacyIndexPath, join(this.config.dataDir, "mail-embeddings.bin")]) {
        try {
          await rm(path);
          removed = true;
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
          // Windows refuses to delete an open file. The database goes first, so a busy -wal or -shm after it
          // belongs to a new database another process has just opened, and holds no cleared mail.
          const newSidecar = code === "EBUSY" && (path === `${this.dbPath}-wal` || path === `${this.dbPath}-shm`);
          if (code !== "ENOENT" && !newSidecar) {
            throw error;
          }
        }
      }

      await writeFileAtomic(this.generationPath, randomUUID());
      return { path: this.dbPath, removed };
    });
    this.snapshotQueue = run.catch(() => undefined);
    return run;
  }

  async listRecentMessages(limit = 50): Promise<MailboxMessage[]> {
    const snapshot = await this.loadSnapshot();
    return this.buildMailboxMessages(snapshot).slice(0, limit);
  }

  async getLabels(limit = 250): Promise<MailboxLabel[]> {
    const snapshot = await this.loadSnapshot();
    const messages = this.buildMailboxMessages(snapshot);
    const counts = new Map<
      string,
      {
        label: MailboxLabel;
        threadIds: Set<string>;
      }
    >();

    for (const message of messages) {
      const folderInfo = snapshot.folders.find((folder) => folder.path === message.folder);
      const addCount = (
        id: string,
        name: string,
        type: MailboxLabel["type"],
        specialUse?: string,
      ): void => {
        const existing = counts.get(id) ?? {
          label: {
            id,
            name,
            type,
            messageCount: 0,
            unreadCount: 0,
            threadCount: 0,
            specialUse,
          },
          threadIds: new Set<string>(),
        };

        existing.label.messageCount += 1;
        if (!message.isRead) {
          existing.label.unreadCount += 1;
        }
        existing.threadIds.add(message.threadKey);
        existing.label.threadCount = existing.threadIds.size;
        counts.set(id, existing);
      };

      const normalizedFolderName = normalizeMailboxLabel(message.folder) || message.folder;
      addCount(
        `folder:${normalizedFolderName.toLowerCase()}`,
        normalizedFolderName,
        "folder",
        folderInfo?.specialUse,
      );

      if (folderInfo?.specialUse) {
        const friendly = friendlySpecialUse(folderInfo.specialUse) || folderInfo.specialUse;
        addCount(`special:${friendly.toLowerCase()}`, friendly, "special_use", folderInfo.specialUse);
      }

      for (const label of message.normalizedLabels) {
        addCount(`label:${label.toLowerCase()}`, label, "label");
      }
    }

    // Mirrors realMessageCounts()'s fix for the identical bug: messageCount/unreadCount
    // above were derived from buildMailboxMessages(loadSnapshot()), so — just like
    // storedMessageCount/dedupedMessageCount before that fix — they silently plateaued
    // at DEFAULT_SNAPSHOT_LIMIT (5000) on a mailbox bigger than that. A "folder"/
    // "special_use" label maps onto exactly one `folder` column value, so its true
    // count is a cheap indexed COUNT(*)/GROUP BY away — recompute those here, unbounded
    // by the snapshot cap. (Thread grouping and "label" (custom Proton label) counts
    // still come from the capped scan above: thread_id/References resolution and
    // labels_json membership aren't derivable from a folder-scoped SQL aggregate alone.)
    const db = await this.ensureDb();
    const realFolderCounts = db
      .prepare(`SELECT folder, COUNT(*) AS count, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread FROM messages GROUP BY folder`)
      .all() as Array<{ folder: string; count: number; unread: number }>;
    const realCountsByFolderPath = new Map(
      realFolderCounts.map((row) => [row.folder, { messageCount: Number(row.count), unreadCount: Number(row.unread) }]),
    );

    for (const folder of snapshot.folders) {
      const real = realCountsByFolderPath.get(folder.path);
      if (!real) {
        continue;
      }

      const normalizedFolderName = normalizeMailboxLabel(folder.path) || folder.path;
      const folderId = `folder:${normalizedFolderName.toLowerCase()}`;
      const existingFolderEntry = counts.get(folderId);
      if (existingFolderEntry) {
        existingFolderEntry.label.messageCount = real.messageCount;
        existingFolderEntry.label.unreadCount = real.unreadCount;
      } else {
        // Every one of this folder's messages was aged out of the capped snapshot above
        // (all older than the newest DEFAULT_SNAPSHOT_LIMIT mailbox-wide), so the loop
        // above never discovered it at all. Synthesize its entry directly from the
        // accurate SQL counts rather than silently omitting the folder.
        counts.set(folderId, {
          label: {
            id: folderId,
            name: normalizedFolderName,
            type: "folder",
            messageCount: real.messageCount,
            unreadCount: real.unreadCount,
            threadCount: 0,
            specialUse: folder.specialUse,
          },
          threadIds: new Set<string>(),
        });
      }

      if (folder.specialUse) {
        const friendly = friendlySpecialUse(folder.specialUse) || folder.specialUse;
        const specialId = `special:${friendly.toLowerCase()}`;
        const existingSpecialEntry = counts.get(specialId);
        if (existingSpecialEntry) {
          existingSpecialEntry.label.messageCount = real.messageCount;
          existingSpecialEntry.label.unreadCount = real.unreadCount;
        } else {
          counts.set(specialId, {
            label: {
              id: specialId,
              name: friendly,
              type: "special_use",
              messageCount: real.messageCount,
              unreadCount: real.unreadCount,
              threadCount: 0,
              specialUse: folder.specialUse,
            },
            threadIds: new Set<string>(),
          });
        }
      }
    }

    return [...counts.values()]
      .map((entry) => entry.label)
      .sort((left, right) => {
        if (right.messageCount !== left.messageCount) {
          return right.messageCount - left.messageCount;
        }
        return left.name.localeCompare(right.name);
      })
      .slice(0, limit);
  }

  async getThreads(input: { query?: string; folder?: string; label?: string; limit?: number; offset?: number } = {}): Promise<{
    total: number;
    hasMore: boolean;
    offset: number;
    nextOffset?: number;
    threads: ThreadSummary[];
    lastSyncAt?: string;
    indexFreshnessMinutes?: number;
    stale?: true;
    messagesCapped?: boolean;
  }> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);

    let messages: EmailSummary[];
    let threadKeys: Map<string, string> | undefined;
    let messagesCapped = false;
    const hasFilter = Boolean(input.folder || input.label || input.query);
    if (hasFilter) {
      // Filter/search in SQL first — mirroring how search() builds its SQL query
      // before any snapshot-size limiting — so a thread whose messages sit entirely
      // outside the DEFAULT_SNAPSHOT_LIMIT-capped snapshot is never silently missed
      // just because a folder/label/query filter was given.
      const loaded = this.loadThreadCandidateMessages(db, input);
      messages = loaded.messages;
      threadKeys = loaded.threadKeys;
    } else {
      // No filter at all: a huge mailbox still needs SOME cap on what's fetched, so
      // keep the deliberate DEFAULT_SNAPSHOT_LIMIT cap here — but surface it via
      // messagesCapped instead of silently truncating, since real pagination over an
      // un-scoped "every thread" view isn't possible without a separate thread index.
      messages = this.loadMessages(db, {});
      messagesCapped = messages.length >= DEFAULT_SNAPSHOT_LIMIT;
    }

    const snapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages };
    // includeMessages:true so the query check below can look at EVERY message's subject, not
    // just thread.subject (which buildThreads derives from the single LATEST message). Found
    // live via the fix above: once loadThreadCandidateMessages() correctly pulls in a
    // reference-chain thread's full membership even when the query only matched its root, this
    // filter's old `thread.subject` check started wrongly excluding that thread entirely — the
    // root's subject may share nothing with the thread's most recent reply (e.g. root "Invoice
    // 03/2026" vs. latest reply "Question about VAT"). Checking every message means a thread
    // the SQL prefilter already proved relevant is never re-excluded by which message happened
    // to be newest. `messages` is stripped back off in the final return below — callers still
    // get plain ThreadSummary shapes, not the full per-message detail.
    const threads = (this.buildThreads(snapshot, true, threadKeys) as ThreadDetail[]).filter((thread) => {
      if (input.label) {
        const wanted = input.label;
        if (!thread.normalizedLabels.some((label) => searchEquals(label, wanted))) {
          return false;
        }
      }

      if (input.query) {
        const threadLevelHaystack = [
          ...thread.participants.map((participant) => `${participant.name ?? ""} ${participant.address ?? ""}`),
          ...thread.normalizedLabels,
        ].join("\n");
        const matchesAnyMessage = thread.messages.some((message) => searchIncludes(message.subject, input.query as string));
        if (!matchesAnyMessage && !searchIncludes(threadLevelHaystack, input.query)) {
          return false;
        }
      }

      return true;
    });

    const limit = input.limit ?? 100;
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const totalCount = threads.length;
    const summaries: ThreadSummary[] = threads
      .slice(offset, offset + limit)
      .map((thread) => shapeThreadForList(thread));
    return {
      total: totalCount,
      hasMore: totalCount > offset + limit,
      offset,
      ...(totalCount > offset + limit ? { nextOffset: offset + limit } : {}),
      threads: summaries,
      ...this.indexFreshnessFields(snapshot.updatedAt),
      ...(messagesCapped ? { messagesCapped: true } : {}),
    };
  }

  // The answers a reply reminder waits for: messages in the same thread as `messageId`, newer than `sinceIso`,
  // that none of `ownAddresses` wrote.
  async getRepliesSince(messageId: string, sinceIso: string, ownAddresses: string[], onlyFrom?: string[]): Promise<EmailSummary[]> {
    const db = await this.ensureDb();
    const key = normalizeMessageId(messageId);
    if (!key) return [];
    const map = this.loadThreadMap(db);
    const threadKey = map.keyByMessage.get(key);
    if (threadKey === undefined) return [];
    const emailIds = (map.messagesByKey.get(threadKey) ?? []).flatMap((canonicalId) => map.emailIdsByMessage.get(canonicalId) ?? []);
    const since = new Date(sinceIso).getTime();
    return this.loadMessagesByEmailIds(db, emailIds)
      .filter((email) => new Date(email.internalDate || email.date || 0).getTime() > since)
      .filter((email) => !email.from.some((sender) => ownAddresses.some((own) => isSelfAddress(sender.address, own))))
      // A forged In-Reply-To can put any message into a thread, so when the caller names who is expected to answer,
      // only those senders count.
      .filter((email) => !onlyFrom || onlyFrom.length === 0 || email.from.some((sender) => onlyFrom.some((wanted) => isSelfAddress(sender.address, wanted))));
  }

  // The conversation a message belongs to, found by its Message-ID, or by its id when it has none.
  async getThreadForEmail(emailId: string, messageId?: string): Promise<ThreadDetail | undefined> {
    const db = await this.ensureDb();
    const map = this.loadThreadMap(db);
    const known = normalizeMessageId(messageId);
    const canonicalId = known && map.keyByMessage.has(known)
      ? known
      : [...map.emailIdsByMessage].find(([, emailIds]) => emailIds.includes(emailId))?.[0];
    const key = canonicalId === undefined ? undefined : map.keyByMessage.get(canonicalId);
    return key === undefined ? undefined : this.loadThreadByKey(db, key);
  }

  async getThreadById(threadId: string): Promise<ThreadDetail> {
    const db = await this.ensureDb();
    const imapPrefix = "imap:";
    if (threadId.startsWith(imapPrefix)) {
      const rawThreadId = threadId.slice(imapPrefix.length);
      // A thread keyed as "imap:<id>" was grouped directly off the persisted
      // messages.thread_id column (see threadKeyForEmail/resolveThreadKey below) —
      // its full membership can be queried by that column directly, unbounded by
      // the DEFAULT_SNAPSHOT_LIMIT cap. This is what lets a threadId that was valid
      // when the index was smaller keep resolving after the index grows past 5000,
      // instead of throwing "Thread not found" just because its messages aged out
      // of the capped snapshot below.
      const rows = db.prepare(`SELECT * FROM messages WHERE thread_id = ?`).all(rawThreadId);
      if (rows.length > 0) {
        const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
        const syncCheckpoints = this.loadCheckpointsSync(db);
        const messages = rows.map((row) => this.rowToEmailSummary(row as MessageRow));
        const snapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages };
        const thread = (this.buildThreads(snapshot, true) as ThreadDetail[]).find((entry) => entry.id === threadId);
        if (thread) {
          return thread;
        }
      }
    }

    // Threads keyed off a References/In-Reply-To chain ("ref:...") or the
    // participant-signature fallback have no persisted thread_id to query by —
    // resolving them needs the cross-message reference graph. Read the full,
    // uncapped message set here (not the DEFAULT_SNAPSHOT_LIMIT-capped snapshot
    // loadSnapshot() would give us) so a fallback thread entirely outside the
    // newest 5000 messages — or one whose id only comes out right when its
    // complete membership is considered — still resolves instead of throwing
    // "Thread not found".
    const thread = this.loadThreadByKey(db, threadId);
    if (!thread) {
      throw new Error(`Thread not found for id ${threadId}`);
    }
    return thread;
  }

  async getActionableThreads(input: {
    query?: string;
    label?: string;
    limit?: number;
    unreadOnly?: boolean;
    pendingOn?: "you" | "them" | "any";
    offset?: number;
  } = {}): Promise<{
    total: number;
    hasMore: boolean;
    offset: number;
    nextOffset?: number;
    threads: ActionableThreadSummary[];
    lastSyncAt?: string;
    indexFreshnessMinutes?: number;
    stale?: true;
    messagesCapped?: boolean;
  }> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);
    const pendingFilter = input.pendingOn || "any";
    const limit = input.limit ?? 50;
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    // unreadOnly defaults to true (mirrors the JS-level filter below) — the vast
    // majority of calls are therefore SQL-prefilterable by is_read alone, same as
    // label/query. Only unreadOnly:false with no label/query has nothing SQL-expressible
    // to narrow by.
    const unreadOnly = input.unreadOnly !== false;

    let messages: EmailSummary[];
    let threadKeys: Map<string, string> | undefined;
    let messagesCapped = false;
    if (unreadOnly || input.label || input.query) {
      // Same SQL-prefilter-then-expand-by-thread_id pattern getThreads() already uses:
      // any thread that could pass the unreadOnly/label/query filters below has at
      // least one qualifying message found here, so expanding to each match's full
      // thread_id membership (expandCandidatesToFullThreads) builds every such thread
      // complete, unbounded by DEFAULT_SNAPSHOT_LIMIT — instead of only threads whose
      // qualifying message also happened to be in the newest 5000 mailbox-wide.
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (unreadOnly) {
        conditions.push(`is_read = 0`);
      }
      if (input.label) {
        const like = foldedLike(["folder", "labels_json"], input.label);
        conditions.push(like.sql);
        params.push(...like.params);
      }
      if (input.query) {
        const like = foldedLike(["subject", "preview", "from_json", "labels_json"], input.query);
        conditions.push(like.sql);
        params.push(...like.params);
      }
      const sql = `SELECT * FROM messages${conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : ""}`;
      const candidateMessages = db
        .prepare(sql)
        .all(...params)
        .map((row) => this.rowToEmailSummary(row as MessageRow));
      const expanded = this.expandCandidatesToFullThreads(db, candidateMessages);
      messages = expanded.messages;
      threadKeys = expanded.threadKeys;
    } else {
      // unreadOnly explicitly false and no label/query: a genuinely unfiltered "every
      // thread" view, same as getThreads()' unfiltered path — nothing SQL-expressible to
      // narrow by, so keep the deliberate DEFAULT_SNAPSHOT_LIMIT cap but surface it.
      messages = this.loadMessages(db, {});
      messagesCapped = messages.length >= DEFAULT_SNAPSHOT_LIMIT;
    }

    const snapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages };
    const actionable = (this.buildThreads(snapshot, true, threadKeys) as ThreadDetail[])
      .map((thread) => {
        const latestMessage = thread.messages[thread.messages.length - 1];
        const { pendingOn, score } = actionableThreadScore(thread, snapshot.ownerEmail);
        return {
          ...thread,
          latestEmailId: latestMessage?.primaryEmailId,
          latestPreview: latestMessage?.preview,
          latestFrom: latestMessage?.from ?? [],
          latestIsRead: latestMessage?.isRead ?? true,
          latestIsStarred: latestMessage?.isStarred ?? false,
          latestHasAttachments: latestMessage?.hasAttachments ?? false,
          pendingOn,
          score,
        } satisfies ActionableThreadSummary;
      })
      .filter((thread) => {
        if (input.unreadOnly !== false && thread.unreadCount === 0) {
          return false;
        }

        if (pendingFilter !== "any" && thread.pendingOn !== pendingFilter) {
          return false;
        }

        if (input.label) {
          const wanted = input.label;
          if (!thread.normalizedLabels.some((label) => searchEquals(label, wanted))) {
            return false;
          }
        }

        if (input.query) {
          const haystack = [
            thread.subject,
            thread.latestPreview || "",
            ...thread.latestFrom.map((value) => `${value.name ?? ""} ${value.address ?? ""}`),
            ...thread.normalizedLabels,
          ].join("\n");
          if (!searchIncludes(haystack, input.query)) {
            return false;
          }
        }

        return true;
      })
      .sort((left, right) => {
        if (right.score !== left.score) {
          return right.score - left.score;
        }
        const leftTime = new Date(left.latestDate || 0).getTime();
        const rightTime = new Date(right.latestDate || 0).getTime();
        return rightTime - leftTime;
      });

    const totalCount = actionable.length;
    return {
      total: totalCount,
      hasMore: totalCount > offset + limit,
      offset,
      ...(totalCount > offset + limit ? { nextOffset: offset + limit } : {}),
      threads: actionable.slice(offset, offset + limit).map((thread) => shapeThreadForList(thread)),
      ...this.indexFreshnessFields(updatedAt),
      ...(messagesCapped ? { messagesCapped: true } : {}),
    };
  }

  async getSyncCheckpointMap(): Promise<Record<string, MailboxSyncCheckpoint>> {
    // Query sync_state directly — no need to pay loadSnapshot()'s up-to-5000-row
    // message deserialization just to read checkpoints, which never touch a
    // message row at all.
    const db = await this.ensureDb();
    const checkpoints = this.loadCheckpointsSync(db);
    return Object.fromEntries(checkpoints.map((checkpoint) => [checkpoint.folder, checkpoint]));
  }

  async getInboxDigest(input: {
    limit?: number;
    minAgeHours?: number;
  } = {}): Promise<Record<string, unknown>> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);
    const minAgeHours = input.minAgeHours ?? 24;

    // Recent-activity overview (topThreads and the counts below it): a "digest" is
    // inherently about what's recent, so the deliberate DEFAULT_SNAPSHOT_LIMIT cap from
    // loadMessages() is appropriate here — unlike the stale-awaiting-you section below,
    // which specifically needs to find OLD stuff and must not be capped the same way.
    const recentMessages = this.loadMessages(db, {});
    const recentSnapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages: recentMessages };
    const allActionable = (this.buildThreads(recentSnapshot, true) as ThreadDetail[])
      .map((thread) => {
        const latestMessage = thread.messages[thread.messages.length - 1];
        const { pendingOn, score } = actionableThreadScore(thread, ownerEmail);
        return {
          ...thread,
          latestEmailId: latestMessage?.primaryEmailId,
          latestPreview: latestMessage?.preview,
          latestFrom: latestMessage?.from ?? [],
          latestIsRead: latestMessage?.isRead ?? true,
          latestIsStarred: latestMessage?.isStarred ?? false,
          latestHasAttachments: latestMessage?.hasAttachments ?? false,
          pendingOn,
          score,
        } satisfies ActionableThreadSummary;
      })
      .sort((left, right) => {
        if (right.score !== left.score) {
          return right.score - left.score;
        }
        return new Date(right.latestDate || 0).getTime() - new Date(left.latestDate || 0).getTime();
      });

    const now = Date.now();
    const staleThresholdMs = minAgeHours * 60 * 60 * 1000;

    // Stale-awaiting-you: the exact same "find OLD stuff" problem getFollowUpCandidates()
    // has — a thread whose latest message is old enough to qualify may have aged
    // entirely out of recentSnapshot above. SQL-prefilter by date (any qualifying
    // thread's latest message necessarily satisfies this condition itself), then expand
    // to full, uncapped thread membership — mirrors getFollowUpCandidates()' fix.
    const staleRanked = this.loadThreadStats(db)
      .filter((stat) => {
        if (stat.pendingOn !== "you" || !stat.latestDate) {
          return false;
        }
        return now - new Date(stat.latestDate).getTime() >= staleThresholdMs;
      })
      .map((stat) => ({ stat, score: actionableScore(stat) }))
      .sort((left, right) => {
        if (right.score !== left.score) {
          return right.score - left.score;
        }
        return new Date(right.stat.latestDate || 0).getTime() - new Date(left.stat.latestDate || 0).getTime();
      });

    return {
      generatedAt: new Date().toISOString(),
      indexUpdatedAt: updatedAt,
      counts: {
        totalThreads: allActionable.length,
        unreadThreads: allActionable.filter((thread) => thread.unreadCount > 0).length,
        pendingOnYou: allActionable.filter((thread) => thread.pendingOn === "you").length,
        pendingOnThem: allActionable.filter((thread) => thread.pendingOn === "them").length,
        starredThreads: allActionable.filter((thread) => thread.latestIsStarred).length,
        attachmentThreads: allActionable.filter((thread) => thread.latestHasAttachments).length,
        staleAwaitingYou: staleRanked.length,
      },
      // counts/topThreads come from the newest DEFAULT_SNAPSHOT_LIMIT messages only.
      ...(recentMessages.length >= DEFAULT_SNAPSHOT_LIMIT
        ? { countsCapped: true, countsNote: `counts and topThreads cover only the newest ${DEFAULT_SNAPSHOT_LIMIT} indexed messages; counts.staleAwaitingYou covers the whole index (every thread ever), so it is not comparable with them.` }
        : {}),
      ...this.indexFreshnessFields(updatedAt),
      topThreads: allActionable.slice(0, input.limit ?? 10).map((thread) => shapeThreadForList(thread)),
      staleAwaitingYou: staleRanked
        .slice(0, input.limit ?? 10)
        .flatMap(({ stat }) => {
          const thread = this.loadThreadByKey(db, stat.key);
          return thread ? [shapeThreadForList(toActionableSummary(thread, ownerEmail))] : [];
        }),
    };
  }

  async getFollowUpCandidates(input: {
    limit?: number;
    minAgeHours?: number;
    pendingOn?: "you" | "them" | "any";
    offset?: number;
  } = {}): Promise<Record<string, unknown>> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt } = this.loadFoldersAndMetadata(db);
    const minAgeHours = input.minAgeHours ?? 24;
    const pendingOn = input.pendingOn ?? "you";
    const thresholdMs = minAgeHours * 60 * 60 * 1000;
    const now = Date.now();
    const limit = input.limit ?? 25;
    const offset = Math.max(0, Math.floor(input.offset ?? 0));

    // This method's entire purpose is finding OLD threads (minAgeHours), which is the
    // exact opposite of what the DEFAULT_SNAPSHOT_LIMIT-capped loadSnapshot() gives you
    // (the newest 5000 messages mailbox-wide) — a mailbox with more than 5000 recent
    // messages made this structurally incapable of ever surfacing an old candidate.
    // SQL-prefilter by date instead: any thread whose latest message is old enough to
    // qualify below necessarily has that message satisfy this condition itself, so
    // expanding every match to its full thread_id membership (expandCandidatesToFullThreads)
    // is guaranteed not to miss a qualifying thread, unbounded by the snapshot cap.
    // Ranked from the per-thread stats of the whole index; only the page that is returned is built in full.
    const ranked = this.loadThreadStats(db)
      .map((stat) => ({
        stat,
        score: actionableScore(stat),
        ageHours: stat.latestDate
          ? Math.max(0, Math.round((now - new Date(stat.latestDate).getTime()) / (60 * 60 * 1000)))
          : undefined,
      }))
      .filter(({ stat }) => {
        if (pendingOn !== "any" && stat.pendingOn !== pendingOn) {
          return false;
        }
        if (stat.latestDate && now - new Date(stat.latestDate).getTime() < thresholdMs) {
          return false;
        }
        return true;
      })
      .sort((left, right) => {
        if ((right.ageHours ?? 0) !== (left.ageHours ?? 0)) {
          return (right.ageHours ?? 0) - (left.ageHours ?? 0);
        }
        return right.score - left.score;
      });
    const page = ranked.slice(offset, offset + limit).flatMap(({ stat, ageHours }) => {
      const thread = this.loadThreadByKey(db, stat.key);
      if (!thread) return [];
      const summary = toActionableSummary(thread, ownerEmail);
      return [
        {
          ...summary,
          ageHours,
          suggestedAction:
            summary.pendingOn === "you" ? "reply" : summary.pendingOn === "them" ? "follow_up" : "review",
        } satisfies ActionableThreadSummary & {
          ageHours?: number;
          suggestedAction: "reply" | "follow_up" | "review";
        },
      ];
    });

    const totalCount = ranked.length;
    return {
      generatedAt: new Date().toISOString(),
      indexUpdatedAt: updatedAt,
      minAgeHours,
      pendingOn,
      total: totalCount,
      hasMore: totalCount > offset + limit,
      offset,
      ...(totalCount > offset + limit ? { nextOffset: offset + limit } : {}),
      ...this.indexFreshnessFields(updatedAt),
      threads: page.map((thread) => shapeThreadForList(thread)),
    };
  }

  async findDocumentThreads(input: {
    category?: "document" | "invoice" | "contract" | "travel" | "calendar";
    query?: string;
    limit?: number;
  } = {}): Promise<Record<string, unknown>> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);
    const category = input.category || "document";
    const limit = input.limit ?? 25;
    const keywordMap: Record<string, string[]> = {
      document: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "contract", "invoice", "receipt", "ticket"],
      invoice: ["invoice", "receipt", "bill", "payment"],
      contract: ["contract", "agreement", "msa", "dpa", "proposal"],
      travel: ["itinerary", "ticket", "booking", "reservation", "boarding", "hotel", "flight"],
      calendar: ["calendar", "invite", "meeting", "ics"],
    };
    const keywords = keywordMap[category] ?? keywordMap.document;

    // SQL-prefilter by the same keyword haystack the JS-level document filter below
    // checks per attachment (attachments_json carries filename/contentType/kind; subject/
    // preview/attachment_text cover the rest) — a safe, over-inclusive superset, same
    // pattern as getThreads()' fix — then expand every match to its full thread_id
    // membership so a matching document thread outside DEFAULT_SNAPSHOT_LIMIT is never
    // silently missed. A message with no attachments can never contribute a document
    // match regardless of its text, so has_attachments = 1 narrows this further.
    // The keywords are fixed lower-case English words, and the JS filter below lower-cases the haystack, so
    // the native LOWER() is exactly right here. FOLD() would run a JavaScript function over the whole of
    // attachment_text for every row, which is several times slower for no gain.
    const keywordConditions = keywords.map(
      () =>
        `(LOWER(attachments_json) LIKE ? ESCAPE '\\' OR LOWER(subject) LIKE ? ESCAPE '\\' OR LOWER(preview) LIKE ? ESCAPE '\\' OR LOWER(attachment_text) LIKE ? ESCAPE '\\')`,
    );
    const keywordParams: unknown[] = [];
    for (const keyword of keywords) {
      const needle = `%${escapeLike(keyword)}%`;
      keywordParams.push(needle, needle, needle, needle);
    }
    const candidateMessages = db
      .prepare(`SELECT * FROM messages WHERE has_attachments = 1 AND (${keywordConditions.join(" OR ")})`)
      .all(...keywordParams)
      .map((row) => this.rowToEmailSummary(row as MessageRow));
    const expanded = this.expandCandidatesToFullThreads(db, candidateMessages);
    const snapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages: expanded.messages };

    const matches = (this.buildThreads(snapshot, true, expanded.threadKeys) as ThreadDetail[])
      .map((thread) => {
        const documents = thread.messages.flatMap((message) =>
          message.attachments.filter((attachment) => {
            const haystack = [
              attachment.filename || "",
              attachment.contentType || "",
              attachment.kind || "",
              message.subject,
              message.preview || "",
              message.attachmentText || "",
            ]
              .join(" ")
              .toLowerCase();
            return keywords.some((keyword) => haystack.includes(keyword));
          }).map((attachment) => ({
            emailId: message.primaryEmailId,
            subject: message.subject,
            filename: attachment.filename,
            kind: attachment.kind,
            contentType: attachment.contentType,
          })),
        );

        return {
          ...thread,
          documents,
        };
      })
      .filter((thread) => {
        if (thread.documents.length === 0) {
          return false;
        }
        if (!input.query) {
          return true;
        }
        const haystack = [
          thread.subject,
          ...thread.documents.map((document) => `${document.filename || ""} ${document.subject}`),
        ].join("\n");
        return searchIncludes(haystack, input.query);
      })
      .sort((left, right) => {
        if (right.documents.length !== left.documents.length) {
          return right.documents.length - left.documents.length;
        }
        return new Date(right.latestDate || 0).getTime() - new Date(left.latestDate || 0).getTime();
      });

    const offset = 0;
    const totalCount = matches.length;
    return {
      generatedAt: new Date().toISOString(),
      indexUpdatedAt: snapshot.updatedAt,
      category,
      total: totalCount,
      hasMore: totalCount > offset + limit,
      threads: matches.slice(offset, offset + limit),
    };
  }

  async getMeetingPrep(input: {
    person?: string;
    domain?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);
    const personNeedle = input.person || undefined;
    const domainNeedle = input.domain?.toLowerCase();
    const limit = input.limit ?? 10;

    const conditions: string[] = [];
    const params: unknown[] = [];
    if (personNeedle) {
      const like = foldedLike(["from_json", "to_json", "cc_json"], personNeedle);
      conditions.push(like.sql);
      params.push(...like.params);
    }
    if (domainNeedle) {
      const needle = `%@${escapeLike(domainNeedle)}%`;
      conditions.push(`email_id IN (SELECT email_id FROM message_keys WHERE from_key LIKE ? ESCAPE '\\' OR to_key LIKE ? ESCAPE '\\' OR cc_key LIKE ? ESCAPE '\\')`);
      params.push(needle, needle, needle);
    }

    let messages: EmailSummary[];
    let threadKeys: Map<string, string> | undefined;
    let messagesCapped = false;
    if (conditions.length > 0) {
      // SQL-prefilter by participant text (a safe superset over the exact person/domain
      // match applied below), then expand every match to its full thread_id membership —
      // same pattern as getThreads()' fix — so a meeting-prep match outside
      // DEFAULT_SNAPSHOT_LIMIT is never silently missed.
      const sql = `SELECT * FROM messages WHERE ${conditions.join(" OR ")}`;
      const candidateMessages = db
        .prepare(sql)
        .all(...params)
        .map((row) => this.rowToEmailSummary(row as MessageRow));
      const expanded = this.expandCandidatesToFullThreads(db, candidateMessages);
      messages = expanded.messages;
      threadKeys = expanded.threadKeys;
    } else {
      // Neither person nor domain given: nothing SQL-expressible to narrow by — same
      // unavoidable bound as getThreads()' unfiltered path.
      messages = this.loadMessages(db, {});
      messagesCapped = messages.length >= DEFAULT_SNAPSHOT_LIMIT;
    }

    const snapshot: SnapshotData = { ownerEmail, updatedAt, folders, indexedFolders, syncCheckpoints, messages };
    const threads = (this.buildThreads(snapshot, true, threadKeys) as ThreadDetail[])
      .filter((thread) =>
        thread.participants.some((participant) => {
          const participantText = `${participant.name ?? ""} ${participant.address ?? ""}`;
          const participantDomain = extractDomain(participant.address || "");
          if (personNeedle && searchIncludes(participantText, personNeedle)) {
            return true;
          }
          if (domainNeedle && participantDomain === domainNeedle) {
            return true;
          }
          return false;
        }),
      )
      .slice(0, limit);

    const latestInbound = threads.flatMap((thread) =>
      [...thread.messages]
        .reverse()
        .find((message) => !isOutgoingMessage(message, snapshot.ownerEmail))
        ? [([...thread.messages].reverse().find((message) => !isOutgoingMessage(message, snapshot.ownerEmail)) as MailboxMessage)]
        : [],
    );

    return {
      generatedAt: new Date().toISOString(),
      indexUpdatedAt: snapshot.updatedAt,
      filters: {
        person: input.person,
        domain: input.domain,
      },
      totalThreads: threads.length,
      threads,
      latestInbound: latestInbound.slice(0, limit).map((message) => ({
        emailId: message.primaryEmailId,
        subject: message.subject,
        from: message.from,
        date: message.internalDate || message.date,
        preview: message.preview,
      })),
      ...(messagesCapped ? { messagesCapped: true } : {}),
    };
  }

  async runIntegrityCheck(): Promise<{
    ok: boolean;
    integrity: string;
    storedMessageCount: number;
    ftsRowCount: number;
    syncCheckpointCount: number;
  }> {
    const db = await this.ensureDb();
    const integrity = String(
      (db.prepare(`PRAGMA integrity_check`).get() as { integrity_check?: string } | undefined)?.integrity_check || "unknown",
    );
    const storedMessageCount = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM messages`).get() as { count: number }).count,
    );
    const ftsRowCount = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM messages_fts`).get() as { count: number }).count,
    );
    const syncCheckpointCount = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM sync_state`).get() as { count: number }).count,
    );

    return {
      ok: integrity.toLowerCase() === "ok",
      integrity,
      storedMessageCount,
      ftsRowCount,
      syncCheckpointCount,
    };
  }

  private async ensureDb(): Promise<Database.Database> {
    // Another process cleared the index: the open handle still reads the deleted file.
    if (this.db && this.getGeneration() !== this.openGeneration) this.closeDb();
    if (this.db && this.initialized) {
      return this.db;
    }

    // Refuse to open this dataDir's SQLite index if it belongs to a
    // different account than the one currently configured (see
    // account-identity.ts) — must run before the Database constructor below
    // ever touches the file, so a mismatched account can never read a
    // single row of the previous account's index.
    await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);

    await mkdir(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    const isFirstOpen = !this.db;
    if (isFirstOpen) this.openGeneration = this.getGeneration();
    const db = this.db ?? new Database(this.dbPath);
    if (isFirstOpen) {
      this.chmodDbFiles();
      // SQLite's LOWER() only folds ASCII and LIKE does not ignore accents, so "łódź" could not find
      // "Łódź" and "pelcova" could not find "Pelcová". Compare folded text on both sides instead.
      db.function("FOLD", { deterministic: true }, (value) => (value == null ? null : searchKey(String(value))));
    }
    // auto_vacuum only takes effect on a brand-new/empty database (page_count 0) —
    // setting the pragma alone does NOT retroactively enable incremental vacuuming
    // on a database that already existed before this line was added, and the
    // periodic incremental_vacuum call (see applySnapshot's full-sync path) is
    // itself a silent no-op until the mode has actually taken effect. Caught on
    // review: every real upgrading install (not a fresh one) has an existing,
    // already-populated database, so this "fix" reclaimed nothing for anyone
    // already hitting the growth problem it was meant to solve — confirmed
    // empirically (insert+delete rows without the pragma, reopen exactly like
    // this method does, incremental_vacuum is a proven no-op: page count doesn't
    // move). SQLite's own documented way to change an existing database's
    // auto_vacuum mode is to set the pragma then VACUUM — the VACUUM rewrites the
    // whole file and applies the pending mode during that rewrite. Do that once,
    // only when needed (mode isn't already INCREMENTAL), so a pre-existing
    // database gets converted exactly once on the first open after this fix,
    // and every open after that is a no-op check.
    db.pragma("auto_vacuum = INCREMENTAL");
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");
    const autoVacuumMode = db.pragma("auto_vacuum", { simple: true }) as number;
    if (autoVacuumMode !== 2) {
      this.log.warn(
        "Converting existing index database to incremental auto_vacuum (one-time)",
        "LocalIndexService",
      );
      db.exec("VACUUM");
    }

    this.runMigrations(db);
    this.rebuildFtsIfNeeded(db);
    this.purgeOldGenerationsOnce(db);
    this.resetIndexIfBodyCharsChanged(db);
    this.db = db;
    await this.maybeImportLegacyIndex(db);

    this.initialized = true;
    return db;
  }

  // The sqlite file (and its WAL/SHM sidecars, when present) can hold sensitive mail
  // content, so restrict them to owner-only access. better-sqlite3's Database
  // constructor has no file-mode option, so this is done with an explicit chmod right
  // after opening. Best-effort: a filesystem that doesn't support chmod should log a
  // warning, not crash the server.
  private chmodDbFiles(): void {
    for (const path of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        chmodSync(path, 0o600);
      } catch (error) {
        // WAL/SHM sidecars come and go with the journal; a missing one is not a problem.
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        this.log.warn("Failed to set restrictive permissions on database file", "LocalIndexService", {
          path,
          error,
        });
      }
    }
  }

  private applySnapshot(
    db: Database.Database,
    input: {
      folders: FolderInfo[];
      folderListComplete?: boolean;
      emails: EmailSummary[];
      syncedAt: string;
      folderStats: Array<MailboxSyncCheckpoint>;
    },
    ownerEmail?: string,
    cleanupExpunged = false,
  ): void {
    this.writeVersion += 1;
    this.threadMapCache = undefined;
    const upsertFolder = db.prepare(`
      INSERT INTO folders (
        path, name, delimiter, special_use, listed, subscribed, flags_json,
        messages, unseen, uid_next, last_indexed_at, last_indexed_count
      ) VALUES (
        @path, @name, @delimiter, @special_use, @listed, @subscribed, @flags_json,
        @messages, @unseen, @uid_next, @last_indexed_at, @last_indexed_count
      )
      ON CONFLICT(path) DO UPDATE SET
        name = excluded.name,
        delimiter = excluded.delimiter,
        special_use = excluded.special_use,
        listed = excluded.listed,
        subscribed = excluded.subscribed,
        flags_json = excluded.flags_json,
        messages = excluded.messages,
        unseen = excluded.unseen,
        uid_next = excluded.uid_next,
        -- A snapshot with no stat for this folder (e.g. the folder-list-only commit of a partial
        -- sync) must not claim the folder was just indexed, or erase its last count.
        last_indexed_at = COALESCE(excluded.last_indexed_at, folders.last_indexed_at),
        last_indexed_count = COALESCE(excluded.last_indexed_count, folders.last_indexed_count)
    `);

    const upsertMessage = db.prepare(`
      INSERT INTO messages (
        email_id, folder, uid, seq, message_id, in_reply_to, references_json, thread_id, subject,
        from_json, to_json, cc_json, bcc_json, reply_to_json, date, internal_date,
        is_read, is_starred, flags_json, size, preview, has_attachments, attachments_json, attachment_text, labels_json,
        is_automated, security_level, delivered_to
      ) VALUES (
        @email_id, @folder, @uid, @seq, @message_id, @in_reply_to, @references_json, @thread_id, @subject,
        @from_json, @to_json, @cc_json, @bcc_json, @reply_to_json, @date, @internal_date,
        @is_read, @is_starred, @flags_json, @size, @preview, @has_attachments, @attachments_json, @attachment_text, @labels_json,
        @is_automated, @security_level, @delivered_to
      )
      ON CONFLICT(email_id) DO UPDATE SET
        folder = excluded.folder,
        uid = excluded.uid,
        seq = excluded.seq,
        message_id = excluded.message_id,
        in_reply_to = excluded.in_reply_to,
        -- A metadata-only refresh reads no headers and arrives with an empty list.
        references_json = CASE WHEN excluded.references_json = '[]' THEN messages.references_json ELSE excluded.references_json END,
        thread_id = excluded.thread_id,
        subject = excluded.subject,
        from_json = excluded.from_json,
        to_json = excluded.to_json,
        cc_json = excluded.cc_json,
        bcc_json = excluded.bcc_json,
        reply_to_json = excluded.reply_to_json,
        date = excluded.date,
        internal_date = excluded.internal_date,
        is_read = excluded.is_read,
        is_starred = excluded.is_starred,
        flags_json = excluded.flags_json,
        size = excluded.size,
        -- A cheap flags-only sync (no message source fetched) leaves preview/
        -- attachment_text unset on the incoming row. IMAP content for a fixed
        -- UID is immutable — only flags change — so preserving the existing
        -- indexed value here is always correct, never stale.
        preview = COALESCE(excluded.preview, messages.preview),
        has_attachments = excluded.has_attachments,
        attachments_json = excluded.attachments_json,
        attachment_text = COALESCE(excluded.attachment_text, messages.attachment_text),
        labels_json = excluded.labels_json,
        -- Same reasoning: a flags-only refresh fetches no headers, so is_automated arrives
        -- NULL; the headers of a fixed UID never change, so keeping the stored verdict is safe.
        security_level = COALESCE(excluded.security_level, messages.security_level),
        is_automated = COALESCE(excluded.is_automated, messages.is_automated),
        delivered_to = COALESCE(excluded.delivered_to, messages.delivered_to)
      RETURNING preview, attachment_text
    `);
    const writeKeys = db.prepare(`
      INSERT INTO message_keys (email_id, subject_key, preview_key, from_key, to_key, cc_key, bcc_key, labels_key, folder_key)
      VALUES (@email_id, FOLD(@subject), FOLD(@preview), FOLD(@from_json), FOLD(@to_json), FOLD(@cc_json), FOLD(@bcc_json), FOLD(@labels_json), FOLD(@folder))
      ON CONFLICT(email_id) DO UPDATE SET
        subject_key = excluded.subject_key, preview_key = excluded.preview_key, from_key = excluded.from_key,
        to_key = excluded.to_key, cc_key = excluded.cc_key, bcc_key = excluded.bcc_key,
        labels_key = excluded.labels_key, folder_key = excluded.folder_key
    `);
    const upsertSyncState = db.prepare(`
      INSERT INTO sync_state (
        folder, uid_validity, uid_next, highest_uid, last_sync_at, last_full_sync_at, strategy, changed, fetched, total, backfilled_to_uid, incremental_resume_uid
      ) VALUES (
        @folder, @uid_validity, @uid_next, @highest_uid, @last_sync_at, @last_full_sync_at, @strategy, @changed, @fetched, @total, @backfilled_to_uid, @incremental_resume_uid
      )
      ON CONFLICT(folder) DO UPDATE SET
        uid_validity = excluded.uid_validity,
        uid_next = excluded.uid_next,
        highest_uid = excluded.highest_uid,
        last_sync_at = excluded.last_sync_at,
        last_full_sync_at = COALESCE(excluded.last_full_sync_at, sync_state.last_full_sync_at),
        strategy = excluded.strategy,
        changed = excluded.changed,
        fetched = excluded.fetched,
        total = excluded.total,
        backfilled_to_uid = excluded.backfilled_to_uid,
        incremental_resume_uid = excluded.incremental_resume_uid
    `);

    // email_id is not indexed in an FTS5 table, so rows are reached by rowid through message_fts_rows. Deleting a
    // message removes its row by trigger.
    const insertFts = db.prepare(`
      INSERT INTO messages_fts (
        email_id, subject, preview, folder, labels, participants, attachment_names
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const findFtsRow = db.prepare(`SELECT fts_rowid FROM message_fts_rows WHERE email_id = ?`);
    const readFts = db
      .prepare(`SELECT email_id, subject, preview, folder, labels, participants, attachment_names FROM messages_fts WHERE rowid = ?`)
      .raw();
    const deleteFtsRow = db.prepare(`DELETE FROM messages_fts WHERE rowid = ?`);
    const deleteFtsByEmailId = db.prepare(`DELETE FROM messages_fts WHERE email_id = ?`);
    const mapFtsRow = db.prepare(`INSERT OR REPLACE INTO message_fts_rows (email_id, fts_rowid) VALUES (?, ?)`);
    const messageExists = db.prepare(`SELECT 1 FROM messages WHERE email_id = ?`);
    const writeFts = (emailId: string, columns: string[], existed: boolean) => {
      const mapped = findFtsRow.get(emailId) as { fts_rowid: number } | undefined;
      const current = mapped ? (readFts.get(mapped.fts_rowid) as string[] | undefined) : undefined;
      if (mapped && current?.[0] === emailId) {
        // Flags are not searched text: most refreshes change nothing here.
        if (columns.every((value, index) => current[index + 1] === value)) return;
        deleteFtsRow.run(mapped.fts_rowid);
      } else if (existed) {
        // No usable map entry (an older version sharing the index wrote the row): the one case left that scans.
        deleteFtsByEmailId.run(emailId);
      }
      mapFtsRow.run(emailId, insertFts.run(emailId, ...columns).lastInsertRowid);
    };
    const upsertBody = db.prepare(`
      INSERT INTO message_bodies (email_id, body) VALUES (?, ?)
      ON CONFLICT(email_id) DO UPDATE SET body = excluded.body
    `);
    const readBody = db.prepare(`SELECT body FROM message_bodies WHERE email_id = ?`);
    // The UIDVALIDITY-embedding id format is optional per-caller (createEmailId):
    // a message indexed before that fix lives here under the old 3-field id
    // (<folder>::<uid>::<checksum>, no uidValidity), while a sync running the
    // current code now mints a 4-field id (<folder>::<uidValidity>::<uid>::
    // <checksum>) for the exact same physical message. ON CONFLICT(email_id)
    // in upsertMessage never sees this — the id STRING changed even though
    // the message didn't — so left alone, the old row is never touched and a
    // second, disjoint row appears for one physical message (see the
    // migration loop below). This is a targeted single-row lookup by the
    // exact old-format id (computed directly from folder+uid, not searched
    // for), so it's a cheap indexed PK read on every sync and, once the old
    // row is migrated away below, a cheap negative lookup forever after.
    const findLegacyRow = db.prepare(`SELECT preview, attachment_text FROM messages WHERE email_id = ?`);
    const deleteLegacyRow = db.prepare(`DELETE FROM messages WHERE email_id = ?`);
    const setMetadata = db.prepare(`
      INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    const getStoredSyncState = db.prepare(`SELECT uid_validity FROM sync_state WHERE folder = ?`);
    const deleteMessagesForFolder = db.prepare(`DELETE FROM messages WHERE folder = ?`);
    const listStoredFolderPaths = db.prepare(`SELECT path FROM folders`);
    const deleteSyncStateForFolder = db.prepare(`DELETE FROM sync_state WHERE folder = ?`);
    const deleteFolderRow = db.prepare(`DELETE FROM folders WHERE path = ?`);
    const createSnapshotUidTable = db.prepare(`
      CREATE TEMP TABLE IF NOT EXISTS temp_snapshot_uids (
        uid INTEGER PRIMARY KEY
      )
    `);

    const transaction = db.transaction(() => {
      setMetadata.run("schemaVersion", String(DB_SCHEMA_VERSION));
      setMetadata.run("ownerEmail", ownerEmail || "");
      setMetadata.run("updatedAt", input.syncedAt);
      const foldersWithResetCheckpoint = new Set<string>();

      for (const folderStat of input.folderStats) {
        const stored = getStoredSyncState.get(folderStat.folder) as { uid_validity?: string | null } | undefined;
        const storedUidValidity = stored?.uid_validity ?? null;
        const serverUidValidity = folderStat.uidValidity ?? null;
        if (storedUidValidity && serverUidValidity && storedUidValidity !== serverUidValidity) {
          this.log.warn(
            `UIDVALIDITY changed for folder ${folderStat.folder}, clearing local index.`,
            "LocalIndexService",
            {
              folder: folderStat.folder,
              storedUidValidity,
              serverUidValidity,
            },
          );
          deleteMessagesForFolder.run(folderStat.folder);
          foldersWithResetCheckpoint.add(folderStat.folder);
        } else if (!storedUidValidity && serverUidValidity) {
          // No generation on record, so check the rows themselves.
          this.purgeOtherGenerations(db, folderStat.folder, serverUidValidity);
        }
      }

      // The "empty" strategy carries no UID range at all, so the range-scoped
      // expunge-detection below (cleanupExpunged) never runs for it — a folder
      // genuinely emptied on the server would otherwise keep its previously-
      // indexed messages forever. folderObservedEmpty is only set when the
      // server reported exists === 0 on a successful SELECT, never on a
      // failed/interrupted fetch, so this purge only fires on a real
      // observation. Scoped strictly to that one folder.
      // UIDs from uidNext on did not exist yet: such a message was moved there since.
      const deleteUidsBelow = db.prepare(`DELETE FROM messages WHERE folder = ? AND uid < ?`);
      for (const folderStat of input.folderStats) {
        if (folderStat.folderObservedEmpty) {
          deleteUidsBelow.run(folderStat.folder, folderStat.uidNext ?? Number.MAX_SAFE_INTEGER);
        }
      }

      // Only prune when the caller has asserted `folders` is the complete,
      // unfiltered folder list (collectEmailsForIndex's real callers always
      // pass folderListComplete:true — see its own comment). A caller that
      // seeds/merges a deliberately partial folders array must not have
      // folders it simply didn't mention this round wiped out. When it does
      // hold, any locally-indexed path missing from it was genuinely deleted
      // or renamed on the server (e.g. from Proton webmail, not through this
      // server's own delete_folder/delete_label) — without this, that
      // folder's messages, FTS rows and sync checkpoint stayed in the local
      // index forever, inflating folder_stats/analytics with a folder that
      // no longer exists, since nothing else ever pruned the `folders` table.
      //
      // `folders.length > 0` is also required: getFolders() returns whatever
      // the IMAP LIST response contains with no validation, so a successful
      // but empty response (plausible during a reconnect/transient degraded
      // state at the server) would still arrive here with folderListComplete
      // true. An empty list is indistinguishable from "the server briefly
      // returned nothing" and must never be read as "confirmed complete and
      // every previously-known folder is gone" — treating it that way would
      // prune every stored folder, message, FTS row and sync checkpoint in
      // one transaction, a full local-index wipe with no real folder
      // deletion having happened.
      //
      // Known, accepted tradeoff (not a bug): a folder renamed server-side
      // between two complete-list syncs looks identical to delete+recreate
      // here — old-path-missing plus new-path-present in the same snapshot.
      // The old path gets pruned (losing its sync checkpoint and all
      // message read/starred/label state) and the new path starts fresh
      // with a full re-sync. Renames aren't distinguishable from
      // delete+recreate given only a before/after folder-path list, so this
      // is left as-is rather than attempting rename detection.
      if (input.folderListComplete && input.folders.length > 0) {
        const currentPaths = new Set(input.folders.map((folder) => folder.path));
        for (const stored of listStoredFolderPaths.all() as Array<{ path: string }>) {
          if (currentPaths.has(stored.path)) continue;
          deleteMessagesForFolder.run(stored.path);
          deleteSyncStateForFolder.run(stored.path);
          deleteFolderRow.run(stored.path);
        }
      }

      // A folder listed without a stat keeps the time of its last sync: a manual sync commits each folder's
      // messages before the list that creates the folder row.
      const lastSynced = db.prepare(`SELECT last_sync_at, fetched FROM sync_state WHERE folder = ?`);
      for (const folder of input.folders) {
        const folderStat = input.folderStats.find((entry) => entry.folder === folder.path);
        const earlier = folderStat
          ? undefined
          : (lastSynced.get(folder.path) as { last_sync_at: string | null; fetched: number | null } | undefined);
        upsertFolder.run({
          path: folder.path,
          name: folder.name,
          delimiter: folder.delimiter,
          special_use: folder.specialUse ?? null,
          listed: folder.listed ? 1 : 0,
          subscribed: folder.subscribed ? 1 : 0,
          flags_json: JSON.stringify(folder.flags),
          messages: folder.messages ?? null,
          unseen: folder.unseen ?? null,
          uid_next: folder.uidNext ?? null,
          last_indexed_at: folderStat ? input.syncedAt : earlier?.last_sync_at ?? null,
          last_indexed_count: folderStat ? folderStat.fetched ?? null : earlier?.fetched ?? null,
        });
      }

      for (const folderStat of input.folderStats) {
        const resetCheckpoint = foldersWithResetCheckpoint.has(folderStat.folder);
        upsertSyncState.run({
          folder: folderStat.folder,
          // The new generation is kept through a reset, so that the next change is noticed too.
          uid_validity: folderStat.uidValidity ?? null,
          uid_next: folderStat.uidNext ?? null,
          highest_uid: resetCheckpoint ? null : folderStat.highestUid ?? null,
          last_sync_at: folderStat.lastSyncAt ?? input.syncedAt,
          last_full_sync_at:
            !resetCheckpoint && folderStat.strategy === "full"
              ? folderStat.lastFullSyncAt ?? folderStat.lastSyncAt ?? input.syncedAt
              : folderStat.lastFullSyncAt ?? null,
          strategy: folderStat.strategy ?? null,
          changed: folderStat.changed ? 1 : 0,
          fetched: folderStat.fetched ?? null,
          total: folderStat.total ?? null,
          backfilled_to_uid: resetCheckpoint ? null : folderStat.backfilledToUid ?? null,
          incremental_resume_uid: resetCheckpoint ? null : folderStat.incrementalResumeUid ?? null,
        });
      }

      for (const email of input.emails) {
        // Migration: reconcile an old-format row for this same physical
        // message (same folder+uid) before inserting under the incoming id.
        // createEmailId(folder, uid) with no uidValidity always reconstructs
        // what the pre-UIDVALIDITY-fix id for this folder+uid would have
        // been — no search required. When email.id itself is already that
        // old format (legacyEmailId === email.id), there's nothing to
        // migrate: the row below is written under that same id as always.
        // A genuine UIDVALIDITY change (different generation reusing this
        // UID) can't be misdetected here: the folder-wipe above already
        // deleted every row for this folder before this loop runs whenever
        // the server's UIDVALIDITY no longer matches what was stored, so any
        // old-format row still found at this point is guaranteed to be the
        // same generation, not a stale one.
        //
        // parseEmailId documents a THIRD, even older shape on top of the
        // 3-field one above: <encodedFolder>::<uid>, no checksum at all —
        // from before the checksum suffix existed. A row can still be
        // sitting under that shape (an index that predates the checksum
        // feature and was never fully re-synced for this folder), and it
        // needs the exact same reconcile-then-delete treatment, or it's
        // never found and a duplicate row appears alongside it. Mirror
        // createEmailId's folder encoding but without a checksum suffix —
        // this is exactly what parseEmailId's legacy (no-checksum) branch
        // expects to parse back apart.
        let legacyPreview: string | null = null;
        let legacyAttachmentText: string | null = null;
        const legacyEmailId = createEmailId(email.folder, email.uid);
        const legacyEmailId2Field = `${encodeURIComponent(email.folder)}::${email.uid}`;
        // Check the more-recent (3-field) shape first, then the older
        // (2-field) one — a partially-migrated-through-both-stages index is
        // a genuinely degenerate case, but checking newest-first and
        // deleting whichever legacy rows are actually found still converges
        // to exactly one surviving row, never a crash or a lingering
        // duplicate, regardless of which (or both) exist.
        if (legacyEmailId !== email.id) {
          const legacyRow = findLegacyRow.get(legacyEmailId) as
            | { preview: string | null; attachment_text: string | null }
            | undefined;
          if (legacyRow) {
            legacyPreview = legacyRow.preview;
            legacyAttachmentText = legacyRow.attachment_text;
            deleteLegacyRow.run(legacyEmailId);
          }
        }
        if (legacyEmailId2Field !== email.id) {
          const legacyRow2Field = findLegacyRow.get(legacyEmailId2Field) as
            | { preview: string | null; attachment_text: string | null }
            | undefined;
          if (legacyRow2Field) {
            legacyPreview = legacyPreview ?? legacyRow2Field.preview;
            legacyAttachmentText = legacyAttachmentText ?? legacyRow2Field.attachment_text;
            deleteLegacyRow.run(legacyEmailId2Field);
          }
        }

        const existed = messageExists.get(email.id) !== undefined;

        // RETURNING gives back the post-COALESCE stored values, not the raw
        // incoming ones — a flags-only sync omits source/preview, and the
        // messages table upsert already preserves the prior indexed preview/
        // attachment_text in that case (IMAP content for a fixed UID is
        // immutable). Without this, the FTS row below would be rebuilt from
        // the incoming (empty) values and lose body-text searchability on
        // every metadata-only refresh, even though the stored row is intact.
        // The same COALESCE-style preservation applies to a migrated legacy
        // row above: this is an INSERT under a brand-new id, so
        // ON CONFLICT's COALESCE never fires for it — legacyPreview/
        // legacyAttachmentText fill that role instead.
        const persisted = upsertMessage.get({
          email_id: email.id,
          folder: email.folder,
          uid: email.uid,
          seq: email.seq,
          message_id: email.messageId ?? null,
          in_reply_to: email.inReplyTo ?? null,
          references_json: JSON.stringify(email.references ?? []),
          thread_id: email.threadId ?? null,
          subject: email.subject,
          from_json: JSON.stringify(email.from),
          to_json: JSON.stringify(email.to),
          cc_json: JSON.stringify(email.cc),
          bcc_json: JSON.stringify(email.bcc),
          reply_to_json: JSON.stringify(email.replyTo),
          date: email.date ?? null,
          internal_date: email.internalDate ?? null,
          is_read: email.isRead ? 1 : 0,
          is_starred: email.isStarred ? 1 : 0,
          flags_json: JSON.stringify(email.flags),
          size: email.size ?? null,
          preview: email.preview ?? legacyPreview,
          has_attachments: email.hasAttachments ? 1 : 0,
          attachments_json: JSON.stringify(email.attachments),
          attachment_text: email.attachmentText ?? legacyAttachmentText,
          labels_json: JSON.stringify(email.labels),
          security_level: email.securityLevel ?? null,
          is_automated: email.isAutomated === undefined ? null : email.isAutomated ? 1 : 0,
          delivered_to: email.deliveredTo ?? null,
        }) as { preview: string | null; attachment_text: string | null };

        writeKeys.run({
          email_id: email.id,
          folder: email.folder,
          subject: email.subject,
          preview: persisted.preview,
          from_json: JSON.stringify(email.from),
          to_json: JSON.stringify(email.to),
          cc_json: JSON.stringify(email.cc),
          bcc_json: JSON.stringify(email.bcc),
          labels_json: JSON.stringify(email.labels),
        });
        // Like preview, the longer text is kept when a flags-only sync brings none, so the FTS row below is
        // rebuilt from what is stored.
        if (email.indexText) upsertBody.run(email.id, email.indexText);
        const body = (readBody.get(email.id) as { body: string } | undefined)?.body;
        writeFts(email.id, ftsColumns(email, body ?? persisted.preview ?? "", persisted.attachment_text ?? undefined), existed);
      }

      // Flags-only sweeps: bring read/starred state of every indexed row of the folder in line with the server and
      // drop rows the server no longer has. Applied after this snapshot's own upserts, which were fetched first.
      for (const folderStat of input.folderStats) {
        const sweep = folderStat.flagSweep;
        if (!sweep || foldersWithResetCheckpoint.has(folderStat.folder)) continue;
        const present = new Set(sweep.present);
        const unseen = new Set(sweep.unseen);
        const flagged = new Set(sweep.flagged);
        // The sweep was taken before this snapshot's details were fetched, so it has nothing to say about
        // those, nor about UIDs from uidNext on, which did not exist yet.
        const fetched = new Set(input.emails.filter((email) => email.folder === folderStat.folder).map((email) => email.uid));
        const sweptBelow = folderStat.uidNext ?? sweep.present.reduce((max, uid) => Math.max(max, uid), 0) + 1;
        const rows = db
          .prepare(`SELECT email_id, uid, is_read, is_starred, flags_json FROM messages WHERE folder = ?`)
          .all(folderStat.folder) as Array<{ email_id: string; uid: number; is_read: number; is_starred: number; flags_json: string | null }>;
        const updateFlags = db.prepare(`UPDATE messages SET is_read = ?, is_starred = ?, flags_json = ? WHERE email_id = ?`);
        const deleteSweptMessage = db.prepare(`DELETE FROM messages WHERE email_id = ?`);
        for (const row of rows) {
          if (fetched.has(row.uid)) continue;
          if (!present.has(row.uid)) {
            if (row.uid < sweptBelow) deleteSweptMessage.run(row.email_id);
            continue;
          }
          const isRead = unseen.has(row.uid) ? 0 : 1;
          const isStarred = flagged.has(row.uid) ? 1 : 0;
          if (isRead === row.is_read && isStarred === row.is_starred) continue;
          let flags: string[] = [];
          try {
            const parsed = JSON.parse(row.flags_json ?? "[]");
            if (Array.isArray(parsed)) flags = parsed.filter((flag): flag is string => typeof flag === "string");
          } catch {
            // keep an empty list
          }
          flags = flags.filter((flag) => flag !== "\\Seen" && flag !== "\\Flagged");
          if (isRead) flags.push("\\Seen");
          if (isStarred) flags.push("\\Flagged");
          updateFlags.run(isRead, isStarred, JSON.stringify(flags), row.email_id);
        }
      }

      if (cleanupExpunged) {
        createSnapshotUidTable.run();
        const clearSnapshotUidTable = db.prepare(`DELETE FROM temp_snapshot_uids`);
        const insertSnapshotUid = db.prepare(`INSERT OR IGNORE INTO temp_snapshot_uids(uid) VALUES (?)`);
        // Scoped to [rangeStartUid, rangeEndUid] — the UID range this call
        // actually re-scanned — not the whole folder. A "full" sync only
        // ever fetches one bounded window (at most a few hundred UIDs out
        // of a folder that can hold tens of thousands), so treating every
        // stored UID outside that window as "expunged" would wipe out every
        // previously-indexed message the moment a later window was synced.
        // This is what made backfill (repeated full:true calls walking the
        // window backward through history) actively destructive before this
        // fix: each new window's sync would delete every message the
        // previous window had just added.
        const deleteExpungedMessages = db.prepare(`
          DELETE FROM messages
          WHERE folder = ?
            AND uid BETWEEN ? AND ?
            AND uid NOT IN (SELECT uid FROM temp_snapshot_uids)
        `);
        const rangesByFullSyncFolder = new Map<string, { uids: Set<number>; rangeStartUid: number; rangeEndUid: number }>();
        for (const folderStat of input.folderStats) {
          if (folderStat.strategy === "full" && folderStat.rangeStartUid !== undefined && folderStat.rangeEndUid !== undefined) {
            rangesByFullSyncFolder.set(folderStat.folder, {
              uids: new Set<number>(),
              rangeStartUid: folderStat.rangeStartUid,
              rangeEndUid: folderStat.rangeEndUid,
            });
          }
        }
        for (const email of input.emails) {
          rangesByFullSyncFolder.get(email.folder)?.uids.add(email.uid);
        }
        for (const [folder, range] of rangesByFullSyncFolder) {
          clearSnapshotUidTable.run();
          for (const uid of range.uids) {
            insertSnapshotUid.run(uid);
          }
          deleteExpungedMessages.run(folder, range.rangeStartUid, range.rangeEndUid);
        }
        clearSnapshotUidTable.run();
      }

      for (const folderStat of input.folderStats) {
        const readAt = folderStat.readAt ?? Date.parse(input.syncedAt);
        for (const { at, change } of this.recentChanges) {
          if (change.folder === folderStat.folder && at >= readAt) this.applyMailboxChange(db, change);
        }
      }
    });

    transaction();

    if (cleanupExpunged) {
      // auto_vacuum = INCREMENTAL (set in ensureDb) only marks freed pages as
      // reclaimable — it doesn't return them to the OS on its own. This companion
      // pragma actually reclaims them. Run it here (outside the transaction, after
      // commit) rather than on every write: this full-sync path is already the
      // heaviest/least-frequent write path, so the extra maintenance cost is
      // proportionate.
      db.pragma("incremental_vacuum");
    }
  }

  // Fills message_keys for rows written before it existed (or by an older searchKey), once.
  private backfillMessageKeys(db: Database.Database): void {
    const stored = db.prepare(`SELECT value FROM metadata WHERE key = 'messageKeyVersion'`).get() as { value: string } | undefined;
    if (stored?.value === MESSAGE_KEY_VERSION) return;
    db.transaction(() => {
      db.exec(`
        INSERT OR REPLACE INTO message_keys (email_id, subject_key, preview_key, from_key, to_key, cc_key, bcc_key, labels_key, folder_key)
        SELECT email_id, FOLD(subject), FOLD(preview), FOLD(from_json), FOLD(to_json), FOLD(cc_json), FOLD(bcc_json), FOLD(labels_json), FOLD(folder)
        FROM messages
      `);
      db.prepare(`INSERT INTO metadata (key, value) VALUES ('messageKeyVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(MESSAGE_KEY_VERSION);
    })();
  }

  // Rebuilds messages_fts from the messages table when it was written by an older version (text stored
  // as-is, so "lodzi" could not find "Łodzi"). One transaction: either every row is converted or none.
  private rebuildFtsIfNeeded(db: Database.Database): void {
    const stored = db.prepare(`SELECT value FROM metadata WHERE key = 'ftsKeyVersion'`).get() as { value: string } | undefined;
    if (stored?.value === FTS_KEY_VERSION) return;
    const total = Number((db.prepare(`SELECT COUNT(*) AS count FROM messages`).get() as { count: number }).count);
    if (total > 0) {
      this.log.info(`Rebuilding the full-text index for ${total} messages (one-time)`, "LocalIndexService");
    }
    const insertFts = db.prepare(`
      INSERT INTO messages_fts (email_id, subject, preview, folder, labels, participants, attachment_names)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const readBody = db.prepare(`SELECT body FROM message_bodies WHERE email_id = ?`);
    const nextBatch = db.prepare(`SELECT rowid AS _rowid, * FROM messages WHERE rowid > ? ORDER BY rowid LIMIT 500`);
    const mapFtsRow = db.prepare(`INSERT OR REPLACE INTO message_fts_rows (email_id, fts_rowid) VALUES (?, ?)`);
    db.transaction(() => {
      db.exec(`DELETE FROM messages_fts; DELETE FROM message_fts_rows;`);
      let after = 0;
      let skipped = 0;
      for (;;) {
        const rows = nextBatch.all(after) as Array<MessageRow & { _rowid: number }>;
        if (rows.length === 0) break;
        for (const row of rows) {
          // One unreadable row must not stop the rebuild: it would repeat, and fail, on every start.
          // That message just has no full-text entry until it is synced again.
          try {
            const email = this.rowToEmailSummary(row);
            const body = (readBody.get(row.email_id) as { body: string } | undefined)?.body;
            mapFtsRow.run(email.id, insertFts.run(email.id, ...ftsColumns(email, body ?? row.preview ?? "", row.attachment_text ?? undefined)).lastInsertRowid);
          } catch (error) {
            skipped += 1;
            this.log.warn("Skipped a message while rebuilding the full-text index", "LocalIndexService", {
              emailId: row.email_id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        after = rows[rows.length - 1]._rowid;
      }
      db.prepare(`INSERT INTO metadata (key, value) VALUES ('ftsKeyVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(FTS_KEY_VERSION);
      if (skipped > 0) {
        this.log.warn(`${skipped} message(s) were left out of the full-text index`, "LocalIndexService");
      }
    })();
  }

  // PROTONMAIL_INDEX_BODY_CHARS differs from the value the index was built with: its rows hold text of the old length
  // (or none), and a flags-only sync never reads a body again, so keeping them would leave search silently uneven. The
  // index is only a copy of the mailbox, so start over; a search on the empty index starts a sync, which refills it
  // (older mail comes back with full syncs, as after clear_index). One transaction: either all of it or nothing.
  private resetIndexIfBodyCharsChanged(db: Database.Database): void {
    const configured = this.config.runtime?.indexBodyChars ?? DEFAULT_INDEX_BODY_CHARS;
    const stored = db.prepare(`SELECT value FROM metadata WHERE key = 'indexBodyChars'`).get() as { value: string } | undefined;
    // No value: built before the setting existed, so from the preview alone.
    if (Number(stored?.value ?? DEFAULT_INDEX_BODY_CHARS) === configured) return;
    const total = Number((db.prepare(`SELECT COUNT(*) AS count FROM messages`).get() as { count: number }).count);
    if (total > 0) {
      this.log.warn(
        `PROTONMAIL_INDEX_BODY_CHARS changed to ${configured}; clearing ${total} indexed messages so they are indexed again with it (the next sync refills the index)`,
        "LocalIndexService",
      );
    }
    db.transaction(() => {
      db.exec(`
        DELETE FROM messages_fts;
        DELETE FROM messages;
        DELETE FROM sync_state;
        UPDATE folders SET last_indexed_at = NULL, last_indexed_count = NULL;
      `);
      const setMetadata = db.prepare(`INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      setMetadata.run("updatedAt", "");
      setMetadata.run("indexBodyChars", String(configured));
    })();
  }

  private runMigrations(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS folders (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        delimiter TEXT NOT NULL,
        special_use TEXT,
        listed INTEGER NOT NULL,
        subscribed INTEGER NOT NULL,
        flags_json TEXT NOT NULL,
        messages INTEGER,
        unseen INTEGER,
        uid_next INTEGER,
        last_indexed_at TEXT,
        last_indexed_count INTEGER
      );

      CREATE TABLE IF NOT EXISTS messages (
        email_id TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        message_id TEXT,
        in_reply_to TEXT,
        references_json TEXT NOT NULL DEFAULT '[]',
        thread_id TEXT,
        subject TEXT NOT NULL,
        from_json TEXT NOT NULL,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        bcc_json TEXT NOT NULL,
        reply_to_json TEXT NOT NULL,
        date TEXT,
        internal_date TEXT,
        is_read INTEGER NOT NULL,
        is_starred INTEGER NOT NULL,
        flags_json TEXT NOT NULL,
        size INTEGER,
        preview TEXT,
        has_attachments INTEGER NOT NULL,
        attachments_json TEXT NOT NULL,
        attachment_text TEXT,
        labels_json TEXT NOT NULL,
        is_automated INTEGER,
        security_level TEXT,
        delivered_to TEXT
      );

      CREATE TABLE IF NOT EXISTS sync_state (
        folder TEXT PRIMARY KEY,
        uid_validity TEXT,
        uid_next INTEGER,
        highest_uid INTEGER,
        last_sync_at TEXT,
        last_full_sync_at TEXT,
        strategy TEXT,
        changed INTEGER NOT NULL DEFAULT 0,
        fetched INTEGER,
        total INTEGER,
        backfilled_to_uid INTEGER,
        incremental_resume_uid INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages(folder);
      CREATE INDEX IF NOT EXISTS idx_messages_message_id ON messages(message_id);
      CREATE INDEX IF NOT EXISTS idx_messages_in_reply_to ON messages(in_reply_to);
      CREATE INDEX IF NOT EXISTS idx_messages_thread_id ON messages(thread_id);
      CREATE INDEX IF NOT EXISTS idx_messages_internal_date ON messages(internal_date);
      CREATE INDEX IF NOT EXISTS idx_messages_folder_date ON messages(folder, internal_date DESC);
      -- The newest-first order every capped read uses (see loadMessages); without it each call sorted the whole table.
      CREATE INDEX IF NOT EXISTS idx_messages_recent ON messages(COALESCE(internal_date, date) DESC, uid DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        email_id UNINDEXED,
        subject,
        preview,
        folder,
        labels,
        participants,
        attachment_names,
        tokenize = 'porter unicode61'
      );
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_keys (
        email_id TEXT PRIMARY KEY REFERENCES messages(email_id) ON DELETE CASCADE,
        subject_key TEXT, preview_key TEXT, from_key TEXT, to_key TEXT,
        cc_key TEXT, bcc_key TEXT, labels_key TEXT, folder_key TEXT
      );

      -- Text beyond the preview, only for messages synced with PROTONMAIL_INDEX_BODY_CHARS above its default. A table of
      -- its own so the wide text is not read with every messages row; it is what messages_fts is rebuilt from.
      CREATE TABLE IF NOT EXISTS message_bodies (
        email_id TEXT PRIMARY KEY REFERENCES messages(email_id) ON DELETE CASCADE,
        body TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS message_fts_rows (
        email_id TEXT PRIMARY KEY,
        fts_rowid INTEGER NOT NULL
      );

      -- The email_id condition guards against a rowid that an older version has since given to another message.
      CREATE TRIGGER IF NOT EXISTS messages_fts_cleanup AFTER DELETE ON messages BEGIN
        DELETE FROM messages_fts
          WHERE rowid = (SELECT fts_rowid FROM message_fts_rows WHERE email_id = OLD.email_id) AND email_id = OLD.email_id;
        DELETE FROM message_fts_rows WHERE email_id = OLD.email_id;
      END;
    `);
    this.ensureMessagesColumns(db);
    this.backfillMessageKeys(db);
    this.backfillFtsRowMap(db);
  }

  private backfillFtsRowMap(db: Database.Database): void {
    const stored = db.prepare(`SELECT value FROM metadata WHERE key = 'ftsRowMapVersion'`).get() as { value: string } | undefined;
    if (stored?.value === FTS_ROW_MAP_VERSION) return;
    db.transaction(() => {
      db.exec(`INSERT OR REPLACE INTO message_fts_rows (email_id, fts_rowid) SELECT email_id, rowid FROM messages_fts`);
      db.prepare(`INSERT INTO metadata (key, value) VALUES ('ftsRowMapVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(FTS_ROW_MAP_VERSION);
    })();
  }

  private purgeOldGenerationsOnce(db: Database.Database): void {
    const stored = db.prepare(`SELECT value FROM metadata WHERE key = 'generationCheckVersion'`).get() as { value: string } | undefined;
    if (stored?.value === GENERATION_CHECK_VERSION) return;
    db.transaction(() => {
      const folders = db.prepare(`SELECT folder, uid_validity FROM sync_state WHERE uid_validity IS NOT NULL`).all() as Array<{ folder: string; uid_validity: string }>;
      for (const { folder, uid_validity } of folders) this.purgeOtherGenerations(db, folder, uid_validity);
      db.prepare(`INSERT INTO metadata (key, value) VALUES ('generationCheckVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(GENERATION_CHECK_VERSION);
    })();
  }

  private purgeOtherGenerations(db: Database.Database, folder: string, uidValidity: string): void {
    const remove = db.prepare(`DELETE FROM messages WHERE email_id = ?`);
    for (const { email_id } of db.prepare(`SELECT email_id FROM messages WHERE folder = ?`).all(folder) as Array<{ email_id: string }>) {
      const generation = idGeneration(email_id);
      if (generation !== undefined && generation !== uidValidity) remove.run(email_id);
    }
  }

  private ensureMessagesColumns(db: Database.Database): void {
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>).map((row) => row.name),
    );

    if (!columns.has("references_json")) {
      db.exec(`ALTER TABLE messages ADD COLUMN references_json TEXT NOT NULL DEFAULT '[]'`);
    }
    if (!columns.has("attachment_text")) {
      db.exec(`ALTER TABLE messages ADD COLUMN attachment_text TEXT`);
    }
    if (!columns.has("security_level")) db.exec(`ALTER TABLE messages ADD COLUMN security_level TEXT`);
    // Nullable on purpose: existing rows read back as NULL (= isAutomated undefined) so the
    // actionable-thread scorer falls back to the sender regex for them instead of treating
    // every pre-migration message as human. A full re-sync backfills the real value.
    if (!columns.has("is_automated")) {
      db.exec(`ALTER TABLE messages ADD COLUMN is_automated INTEGER`);
    }
    // Nullable on purpose: existing rows read back as NULL (= deliveredTo unknown), not
    // "no other addresses on the account" — a full re-sync backfills the real value.
    if (!columns.has("delivered_to")) {
      db.exec(`ALTER TABLE messages ADD COLUMN delivered_to TEXT`);
    }

    const syncStateColumns = new Set(
      (db.prepare(`PRAGMA table_info(sync_state)`).all() as Array<{ name: string }>).map((row) => row.name),
    );
    if (!syncStateColumns.has("backfilled_to_uid")) {
      db.exec(`ALTER TABLE sync_state ADD COLUMN backfilled_to_uid INTEGER`);
    }
    if (!syncStateColumns.has("incremental_resume_uid")) {
      db.exec(`ALTER TABLE sync_state ADD COLUMN incremental_resume_uid INTEGER`);
    }
  }

  private async maybeImportLegacyIndex(db: Database.Database): Promise<void> {
    const hasMetadata = db.prepare(`SELECT value FROM metadata WHERE key = 'schemaVersion'`).get() as
      | { value: string }
      | undefined;
    if (hasMetadata) {
      return;
    }

    try {
      const raw = await readRegularFile(this.legacyIndexPath);
      const legacy = JSON.parse(raw) as LegacyLocalIndexFile;
      this.log.info("Importing legacy JSON mailbox index into SQLite", "LocalIndexService", {
        legacyPath: this.legacyIndexPath,
      });

      this.applySnapshot(
        db,
        {
          folders: legacy.folders ?? [],
          emails: Object.values(legacy.messages ?? {}),
          syncedAt: legacy.updatedAt || new Date().toISOString(),
          folderStats: Object.values(legacy.indexedFolders ?? {}).map((entry) => ({
            folder: entry.path,
            fetched: entry.lastIndexedCount ?? 0,
            total: entry.messages ?? 0,
          })),
        },
        lowerCaseAddress(this.config.smtp.username),
      );
    } catch (error) {
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error as { code?: string }).code === "ENOENT"
        )
      ) {
        this.log.warn("Failed to import legacy JSON mailbox index", "LocalIndexService", error);
      }

      const setMetadata = db.prepare(`
        INSERT INTO metadata (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
      setMetadata.run("schemaVersion", String(DB_SCHEMA_VERSION));
      setMetadata.run("ownerEmail", lowerCaseAddress(this.config.smtp.username) || "");
      setMetadata.run("updatedAt", "");
    }
  }

  private loadCandidateEmails(
    db: Database.Database,
    filters: SearchEmailsInput,
    limitHint: number,
    warnings: string[],
  ): EmailSummary[] {
    const sqlParts = [`SELECT * FROM messages`];
    const params: unknown[] = [];
    const conditions: string[] = [];

    if (filters.query) {
      const { ids: ftsIds, warning } = this.searchFtsIds(db, filters.query, limitHint);
      if (warning) {
        warnings.push(warning);
      }
      if (ftsIds.length === 0) {
        return [];
      }
      conditions.push(`email_id IN (${ftsIds.map(() => "?").join(", ")})`);
      params.push(...ftsIds);
    }

    if (filters.folder) {
      conditions.push(`folder = ?`);
      params.push(filters.folder);
    }
    if (typeof filters.isRead === "boolean") {
      conditions.push(`is_read = ?`);
      params.push(filters.isRead ? 1 : 0);
    }
    if (typeof filters.isStarred === "boolean") {
      conditions.push(`is_starred = ?`);
      params.push(filters.isStarred ? 1 : 0);
    }
    if (typeof filters.hasAttachment === "boolean") {
      conditions.push(`has_attachments = ?`);
      params.push(filters.hasAttachment ? 1 : 0);
    }
    if (filters.subject) {
      const like = foldedLike(["subject"], filters.subject);
      conditions.push(like.sql);
      params.push(...like.params);
    }
    if (filters.senderDomain) {
      conditions.push(`email_id IN (SELECT email_id FROM message_keys WHERE from_key LIKE ? ESCAPE '\\')`);
      params.push(`%${escapeLike(foldSearchText(filters.senderDomain))}%`);
    }
    // from/to/messageId were accepted by search_indexed_emails but never
    // narrowed the SQL candidate scan — only applied afterward by
    // matchesIndexedSearch, against whatever the plain date-ordered LIMIT
    // happened to fetch. On a mailbox bigger than that candidate window
    // (500, or limit*10), a from/to/messageId search silently misses every
    // genuine match older than the window instead of finding it. Mirror the
    // existing senderDomain LIKE pattern (a safe superset pre-filter).
    if (filters.from) {
      const like = foldedLike(["from_json"], filters.from);
      conditions.push(like.sql);
      params.push(...like.params);
    }
    if (filters.to) {
      const like = foldedLike(["to_json", "cc_json", "bcc_json"], filters.to);
      conditions.push(like.sql);
      params.push(...like.params);
    }
    if (filters.messageId) {
      conditions.push(`message_id = ?`);
      params.push(filters.messageId);
    }
    if (filters.threadId) {
      conditions.push(`thread_id = ?`);
      params.push(filters.threadId);
    }
    // Compared as strings against full ISO timestamps, so the bounds are written as full timestamps too. The same
    // days and instants as the live IMAP search (parseDateRange).
    const range = parseDateRange(filters.dateFrom, filters.dateTo);
    if (range.from) {
      conditions.push(`COALESCE(internal_date, date) >= ?`);
      params.push(range.from.toISOString());
    }
    if (range.until) {
      conditions.push(`COALESCE(internal_date, date) < ?`);
      params.push(range.until.toISOString());
    }

    if (conditions.length > 0) {
      sqlParts.push(`WHERE ${conditions.join(" AND ")}`);
    }

    sqlParts.push(`ORDER BY COALESCE(internal_date, date) DESC, uid DESC LIMIT ?`);
    params.push(limitHint);

    const candidates = db
      .prepare(sqlParts.join(" "))
      .all(...params)
      .map((row) => this.rowToEmailSummary(row as MessageRow));
    if (filters.query) this.attachIndexedBodies(db, candidates);
    return candidates;
  }

  // FTS matched these messages on their longer text too, so the query check that follows must see it (see indexedBodies).
  private attachIndexedBodies(db: Database.Database, emails: EmailSummary[]): void {
    for (let start = 0; start < emails.length; start += 400) {
      const chunk = emails.slice(start, start + 400);
      const rows = db
        .prepare(`SELECT email_id, body FROM message_bodies WHERE email_id IN (${chunk.map(() => "?").join(", ")})`)
        .all(...chunk.map((email) => email.id)) as Array<{ email_id: string; body: string }>;
      const bodies = new Map(rows.map((row) => [row.email_id, row.body]));
      for (const email of chunk) {
        const body = bodies.get(email.id);
        if (body) indexedBodies.set(email, body);
      }
    }
  }

  private searchFtsIds(
    db: Database.Database,
    query: string,
    limit: number,
  ): { ids: string[]; warning?: string } {
    const parsed = parseSearchQuery(query);
    // Every term is quoted as a literal FTS5 string, including tokens that collide
    // with FTS5 keywords (AND/OR/NOT/NEAR) or start with a leading hyphen. A quoted
    // term is always treated as literal text by FTS5, never as an operator or a
    // NOT-prefix, so this searches for the term itself instead of silently dropping
    // it (e.g. `AND gate schematics` now matches "AND", "gate" and "schematics" all
    // required, rather than dropping "AND" and searching only the other two).
    // Each term is looked for in its folded form(s): the stored text is a searchKey (see
    // rebuildFtsIfNeeded), so Müller is stored as "muller" and "mueller" and either finds it.
    const quote = (form: string): string => `"${form.replace(/"/g, '""')}"`;
    const match = parsed.residualTerms
      .map((token) => searchNeedles(token).filter(Boolean).map(quote))
      .filter((forms) => forms.length > 0)
      .map((forms) => (forms.length > 1 ? `(${forms.join(" OR ")})` : forms[0]))
      .join(" AND ");

    if (!match) {
      // No terms survived parsing at all (e.g. an empty/whitespace-only query), so
      // the query never actually ran — this is "search couldn't run", not "no results".
      return {
        ids: [],
        warning: `Search query "${query}" contained no searchable terms — the search did not run.`,
      };
    }

    try {
      const ids = db
        .prepare(`SELECT email_id FROM messages_fts WHERE messages_fts MATCH ? LIMIT ?`)
        .all(match, limit)
        .map((row) => String((row as { email_id: string }).email_id));
      return { ids };
    } catch (error) {
      this.log.warn("FTS search failed, falling back to metadata scan", "LocalIndexService", {
        query,
        error,
      });
      return {
        ids: [],
        warning: `Full-text search failed for query "${query}" (likely invalid FTS5 syntax) — results below are empty, not necessarily "no matches". Try a simpler query.`,
      };
    }
  }

  // Metadata/folders only — no messages table query at all. Split out of loadSnapshot()
  // so callers that don't need message rows (getStatus, getThreads, getThreadById) don't
  // pay for them.
  private loadFoldersAndMetadata(db: Database.Database): {
    ownerEmail?: string;
    updatedAt?: string;
    folders: FolderInfo[];
    indexedFolders: IndexedFolderState[];
  } {
    const metadataRows = db
      .prepare(`SELECT key, value FROM metadata`)
      .all() as Array<{ key: string; value: string }>;
    const metadata = Object.fromEntries(metadataRows.map((row) => [row.key, row.value]));

    const folders = db
      .prepare(`SELECT * FROM folders ORDER BY path ASC`)
      .all()
      .map((row) => this.rowToFolderInfo(row as Record<string, unknown>));

    const indexedFolders = db
      .prepare(`
        SELECT path, messages, unseen, special_use, last_indexed_at, last_indexed_count
        FROM folders
        ORDER BY path ASC
      `)
      .all()
      .map((row) => ({
        path: String((row as { path: string }).path),
        messages: (row as { messages?: number }).messages,
        unseen: (row as { unseen?: number }).unseen,
        specialUse: (row as { special_use?: string }).special_use,
        lastIndexedAt: (row as { last_indexed_at?: string }).last_indexed_at,
        lastIndexedCount: (row as { last_indexed_count?: number }).last_indexed_count,
      }));

    return {
      ownerEmail: metadata.ownerEmail || undefined,
      updatedAt: metadata.updatedAt || undefined,
      folders,
      indexedFolders,
    };
  }

  // sync_state only — no messages table query. Used directly by getSyncCheckpointMap()
  // (which never needs a message row) and by loadSnapshot()/getStatus()/getThreads()/
  // getThreadById() so none of them duplicate this query inline.
  private loadCheckpointsSync(db: Database.Database): MailboxSyncCheckpoint[] {
    return db
      .prepare(`
        SELECT folder, uid_validity, uid_next, highest_uid, last_sync_at, last_full_sync_at, strategy, changed, fetched, total, backfilled_to_uid, incremental_resume_uid
        FROM sync_state
        ORDER BY folder ASC
      `)
      .all()
      .map((row) => ({
        folder: String((row as { folder: string }).folder),
        uidValidity: (row as { uid_validity?: string }).uid_validity,
        uidNext: (row as { uid_next?: number }).uid_next,
        highestUid: (row as { highest_uid?: number }).highest_uid,
        lastSyncAt: (row as { last_sync_at?: string }).last_sync_at,
        lastFullSyncAt: (row as { last_full_sync_at?: string }).last_full_sync_at,
        strategy: (row as { strategy?: MailboxSyncCheckpoint["strategy"] }).strategy,
        changed: Boolean((row as { changed?: number }).changed),
        fetched: (row as { fetched?: number }).fetched,
        total: (row as { total?: number }).total,
        // SQLite returns null (not undefined) for an unset column — but
        // planFolderSync distinguishes "no prior backfill" (undefined) from
        // a real floor value, and null <= 1 is true in JS, so a null here
        // was silently treated as "already backfilled to UID 1" on the very
        // first full sync after this column was introduced. Found live:
        // the first sync_emails(full:true) call after upgrading returned
        // changed:false, fetched:0 instead of starting the newest window.
        backfilledToUid: (row as { backfilled_to_uid?: number | null }).backfilled_to_uid ?? undefined,
        // Same NULL-vs-undefined pitfall as backfilledToUid above: planFolderSync
        // treats undefined as "no incremental catch-up in progress" and a real
        // number as "resume from here" — a null read back as null (not undefined)
        // would be indistinguishable from a legitimate resume-at-0 edge case in
        // some comparisons, so map it away explicitly here too.
        incrementalResumeUid: (row as { incremental_resume_uid?: number | null }).incremental_resume_uid ?? undefined,
      } satisfies MailboxSyncCheckpoint));
  }

  // The message-row query, capped at DEFAULT_SNAPSHOT_LIMIT by default — split out of
  // loadSnapshot() so getThreads() can call it directly (or substitute
  // loadThreadCandidateMessages() below) without re-fetching folders/checkpoints.
  private loadMessages(db: Database.Database, options: SnapshotLoadOptions): EmailSummary[] {
    const messageSqlParts = [`SELECT * FROM messages`];
    const messageParams: unknown[] = [];
    const messageConditions: string[] = [];

    if (options.folder) {
      messageConditions.push(`folder = ?`);
      messageParams.push(options.folder);
    }
    if (options.label) {
      const like = foldedLike(["folder", "labels_json"], options.label);
      messageConditions.push(like.sql);
      messageParams.push(...like.params);
    }
    if (typeof options.isRead === "boolean") {
      messageConditions.push(`is_read = ?`);
      messageParams.push(options.isRead ? 1 : 0);
    }
    const sinceFrom = parseDateRange(options.since).from;
    if (sinceFrom) {
      messageConditions.push(`COALESCE(internal_date, date) >= ?`);
      messageParams.push(sinceFrom.toISOString());
    }

    if (messageConditions.length > 0) {
      messageSqlParts.push(`WHERE ${messageConditions.join(" AND ")}`);
    }

    // Cap unfiltered snapshots so thread/status builders never materialize the entire mailbox at once.
    const messageLimit = Math.max(0, options.limit ?? DEFAULT_SNAPSHOT_LIMIT);
    const messageOffset = Math.max(0, options.offset ?? 0);
    messageSqlParts.push(`ORDER BY COALESCE(internal_date, date) DESC, uid DESC LIMIT ? OFFSET ?`);
    messageParams.push(messageLimit, messageOffset);

    return db
      .prepare(messageSqlParts.join(" "))
      .all(...messageParams)
      .map((row) => this.rowToEmailSummary(row as MessageRow));
  }

  // getThreads()'s filtered path: filter/search in SQL first (the same pattern
  // loadCandidateEmails()/search() already use — a safe LIKE-based superset over every
  // field the JS-level filter in getThreads() checks), then expand each match's
  // persisted thread_id membership directly by that column, unbounded by
  // DEFAULT_SNAPSHOT_LIMIT — so a thread is found and built complete even when most of
  // its messages sit outside the newest 5000.
  private loadThreadCandidateMessages(
    db: Database.Database,
    input: { folder?: string; label?: string; query?: string },
  ): { messages: EmailSummary[]; threadKeys?: Map<string, string> } {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (input.folder) {
      conditions.push(`folder = ?`);
      params.push(input.folder);
    }
    if (input.label) {
      const like = foldedLike(["folder", "labels_json"], input.label);
      conditions.push(like.sql);
      params.push(...like.params);
    }
    if (input.query) {
      const like = foldedLike(["subject", "from_json", "to_json", "cc_json", "bcc_json", "labels_json"], input.query);
      conditions.push(like.sql);
      params.push(...like.params);
    }

    const sql = `SELECT * FROM messages${conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : ""}`;
    const candidates = db
      .prepare(sql)
      .all(...params)
      .map((row) => this.rowToEmailSummary(row as MessageRow));

    const byId = new Map(candidates.map((email) => [email.id, email]));

    const threadIds = [...new Set(
      candidates.map((email) => email.threadId?.trim()).filter((id): id is string => Boolean(id)),
    )];
    const CHUNK_SIZE = 200;
    for (let i = 0; i < threadIds.length; i += CHUNK_SIZE) {
      const chunk = threadIds.slice(i, i + CHUNK_SIZE);
      const rows = db
        .prepare(`SELECT * FROM messages WHERE thread_id IN (${chunk.map(() => "?").join(", ")})`)
        .all(...chunk);
      for (const row of rows) {
        const email = this.rowToEmailSummary(row as MessageRow);
        byId.set(email.id, email);
      }
    }

    // A candidate with no persisted thread_id but a References/In-Reply-To header
    // is only a PARTIAL view of its (unpersisted) reference chain — the same chain
    // assignResolvedThreadKeys() walks when buildThreads() runs on whatever we
    // return. Handing back just the SQL-matched subset would make that walk
    // compute a synthetic "ref:..." id from incomplete membership, different from
    // the id an unfiltered getThreads() call would compute for the same thread
    // (see Finding 1 in the thread-identity review). So whenever such a candidate
    // is present, pull in the full, uncapped message set — the same source
    // getThreadById() now uses for these threads — so the thread is always built
    // from its complete membership, filtered query or not.
    if (this.hasUnresolvedReferenceCandidate(db, candidates)) {
      const threadKeys = this.addThreadsFromMap(db, byId);
      return { messages: [...byId.values()], threadKeys };
    }

    return { messages: [...byId.values()] };
  }

  // Adds every message of the threads the given messages belong to (using the thread of every message in the
  // whole index, see loadThreadMap) instead of reading and grouping the entire index each time. Returns those
  // thread keys; buildThreads must use them, because on a partial set of messages it could land on another key.
  private addThreadsFromMap(db: Database.Database, byId: Map<string, EmailSummary>): Map<string, string> {
    const map = this.loadThreadMap(db);
    const wanted = new Set<string>();
    for (const email of byId.values()) {
      const key = map.keyByMessage.get(canonicalMessageKey(email));
      if (key !== undefined) wanted.add(key);
    }
    const emailIds: string[] = [];
    for (const key of wanted) {
      for (const canonicalId of map.messagesByKey.get(key) ?? []) {
        emailIds.push(...(map.emailIdsByMessage.get(canonicalId) ?? []));
      }
    }
    for (const email of this.loadMessagesByEmailIds(db, emailIds)) {
      byId.set(email.id, email);
    }
    return map.keyByMessage;
  }

  // One thread by its id (the thread key), built from its whole membership.
  private loadThreadByKey(db: Database.Database, threadId: string): ThreadDetail | undefined {
    const map = this.loadThreadMap(db);
    const members = map.messagesByKey.get(threadId);
    if (!members) return undefined;
    const emailIds = members.flatMap((canonicalId) => map.emailIdsByMessage.get(canonicalId) ?? []);
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const snapshot: SnapshotData = {
      ownerEmail,
      updatedAt,
      folders,
      indexedFolders,
      syncCheckpoints: this.loadCheckpointsSync(db),
      messages: this.loadMessagesByEmailIds(db, emailIds),
    };
    return (this.buildThreads(snapshot, true, map.keyByMessage) as ThreadDetail[]).find((entry) => entry.id === threadId);
  }

  // The thread of every message in the index, worked out exactly as buildThreads does for a full read, but
  // only the keys are kept. Valid until the index is written to.
  private loadThreadMap(db: Database.Database): ThreadMap {
    return this.loadThreadIndex(db, false).map;
  }

  // For every thread, what the follow-up and digest rankings need, in buildThreads order. Costs one full
  // read per index version, like the map it is built beside.
  private loadThreadStats(db: Database.Database): ThreadStat[] {
    return this.loadThreadIndex(db, true).stats as ThreadStat[];
  }

  private loadThreadIndex(db: Database.Database, withStats: boolean): { map: ThreadMap; stats?: ThreadStat[] } {
    const version = `${this.writeVersion}:${String(db.pragma("data_version", { simple: true }))}`;
    const cached = this.threadMapCache;
    if (cached?.version === version && (!withStats || cached.stats)) {
      return { map: cached.map, stats: cached.stats };
    }
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const snapshot: SnapshotData = {
      ownerEmail,
      updatedAt,
      folders,
      indexedFolders,
      syncCheckpoints: this.loadCheckpointsSync(db),
      messages: this.loadAllMessages(db),
    };
    const resolved = this.assignResolvedThreadKeys(this.buildMailboxMessages(snapshot), ownerEmail);
    const keyByMessage = new Map<string, string>();
    const messagesByKey = new Map<string, string[]>();
    const emailIdsByMessage = new Map<string, string[]>();
    for (const message of resolved) {
      keyByMessage.set(message.canonicalId, message.threadKey);
      emailIdsByMessage.set(message.canonicalId, message.locations.map((location) => location.emailId));
      const members = messagesByKey.get(message.threadKey);
      if (members) members.push(message.canonicalId);
      else messagesByKey.set(message.threadKey, [message.canonicalId]);
    }
    const map = { keyByMessage, messagesByKey, emailIdsByMessage };
    let stats: ThreadStat[] | undefined;
    if (withStats) {
      stats = (this.buildThreads(snapshot, true, keyByMessage) as ThreadDetail[]).map((thread) => {
        const latestMessage = thread.messages[thread.messages.length - 1];
        return {
          key: thread.id,
          latestDate: thread.latestDate,
          unreadCount: thread.unreadCount,
          pendingOn: pendingOnForThread(thread, ownerEmail),
          isStarred: Boolean(latestMessage?.isStarred),
          hasAttachments: Boolean(latestMessage?.hasAttachments),
        };
      });
    }
    this.threadMapCache = { version, map, stats };
    return { map, stats };
  }

  private loadMessagesByEmailIds(db: Database.Database, emailIds: string[]): EmailSummary[] {
    const result: EmailSummary[] = [];
    const CHUNK_SIZE = 500;
    for (let i = 0; i < emailIds.length; i += CHUNK_SIZE) {
      const chunk = emailIds.slice(i, i + CHUNK_SIZE);
      const rows = db.prepare(`SELECT * FROM messages WHERE email_id IN (${chunk.map(() => "?").join(", ")})`).all(...chunk);
      for (const row of rows) result.push(this.rowToEmailSummary(row as MessageRow));
    }
    return result;
  }

  // The check above only looked at the candidate's OWN inReplyTo/references — but a
  // candidate that IS the root of a reference chain has neither (it started the thread),
  // while a reply elsewhere in the mailbox points AT it via In-Reply-To. Found live: a
  // getThreads({query}) match on the root message alone built a 1-message thread instead of
  // the real 3-message thread, because the root has no headers to trip the original check and
  // no persisted thread_id to expand through. A candidate lacking a persisted thread_id is
  // genuinely resolved by full-membership-via-references in exactly two cases: it references
  // something else (the original check), or something else references IT. The in_reply_to
  // column is indexed (idx_messages_in_reply_to), so this stays a targeted lookup per
  // reference-less candidate rather than paying for the full scan on the common case where
  // every candidate already has a native thread_id.
  private hasUnresolvedReferenceCandidate(db: Database.Database, candidates: EmailSummary[]): boolean {
    return candidates.some((email) => {
      if (email.threadId?.trim()) {
        return false;
      }
      if (email.inReplyTo || (email.references?.length ?? 0) > 0) {
        return true;
      }
      if (email.messageId) {
        const referencedByOther = db
          .prepare(`SELECT 1 FROM messages WHERE in_reply_to = ? LIMIT 1`)
          .get(email.messageId);
        if (referencedByOther) {
          return true;
        }
      }
      return false;
    });
  }

  // Uncapped message read, unlike loadMessages() (deliberately capped at
  // DEFAULT_SNAPSHOT_LIMIT). Used only where correctness requires seeing every
  // message regardless of index size — resolving a fallback/reference-chain
  // thread's full membership (see loadThreadCandidateMessages() and
  // getThreadById() above).
  private loadAllMessages(db: Database.Database): EmailSummary[] {
    return db
      .prepare(`SELECT * FROM messages`)
      .all()
      .map((row) => this.rowToEmailSummary(row as MessageRow));
  }

  // Shared second half of the SQL-prefilter-then-expand pattern getThreads()'
  // loadThreadCandidateMessages() introduced: given a set of candidate messages found
  // by some SQL condition, pull in the rest of each candidate's persisted thread_id
  // membership (unbounded by DEFAULT_SNAPSHOT_LIMIT), and — for a candidate whose
  // thread is only resolvable via a References/In-Reply-To chain (no persisted
  // thread_id) — fall back to the full, uncapped message set so that thread is always
  // built from its complete membership rather than a partial view with a different
  // synthetic id (see loadThreadCandidateMessages()'s comment on this same risk).
  // Used by getFollowUpCandidates(), getActionableThreads(), getInboxDigest()'s
  // stale-awaiting-you section, findDocumentThreads(), and getMeetingPrep() below —
  // each has its own SQL candidate query but needs the identical expansion afterward.
  private expandCandidatesToFullThreads(
    db: Database.Database,
    candidates: EmailSummary[],
  ): { messages: EmailSummary[]; threadKeys?: Map<string, string> } {
    const byId = new Map(candidates.map((email) => [email.id, email]));

    const threadIds = [...new Set(
      candidates.map((email) => email.threadId?.trim()).filter((id): id is string => Boolean(id)),
    )];
    const CHUNK_SIZE = 200;
    for (let i = 0; i < threadIds.length; i += CHUNK_SIZE) {
      const chunk = threadIds.slice(i, i + CHUNK_SIZE);
      const rows = db
        .prepare(`SELECT * FROM messages WHERE thread_id IN (${chunk.map(() => "?").join(", ")})`)
        .all(...chunk);
      for (const row of rows) {
        const email = this.rowToEmailSummary(row as MessageRow);
        byId.set(email.id, email);
      }
    }

    // See hasUnresolvedReferenceCandidate()'s comment above (loadThreadCandidateMessages) for
    // why this must also check whether some OTHER message's In-Reply-To points at a
    // header-less candidate, not just the candidate's own inReplyTo/references.
    if (this.hasUnresolvedReferenceCandidate(db, candidates)) {
      const threadKeys = this.addThreadsFromMap(db, byId);
      return { messages: [...byId.values()], threadKeys };
    }

    return { messages: [...byId.values()] };
  }

  private async loadSnapshot(options: SnapshotLoadOptions = {}): Promise<SnapshotData> {
    const db = await this.ensureDb();
    const { ownerEmail, updatedAt, folders, indexedFolders } = this.loadFoldersAndMetadata(db);
    const syncCheckpoints = this.loadCheckpointsSync(db);
    const messages = this.loadMessages(db, options);

    return {
      ownerEmail,
      updatedAt,
      folders,
      indexedFolders,
      syncCheckpoints,
      messages,
    };
  }

  private rowToFolderInfo(row: Record<string, unknown>): FolderInfo {
    return {
      path: String(row.path),
      name: String(row.name),
      delimiter: String(row.delimiter),
      specialUse: typeof row.special_use === "string" ? row.special_use : undefined,
      listed: Boolean(row.listed),
      subscribed: Boolean(row.subscribed),
      flags: safeJsonParse<string[]>(String(row.flags_json || "[]"), []),
      messages: typeof row.messages === "number" ? row.messages : undefined,
      unseen: typeof row.unseen === "number" ? row.unseen : undefined,
      uidNext: typeof row.uid_next === "number" ? row.uid_next : undefined,
    };
  }

  private rowToEmailSummary(row: MessageRow): EmailSummary {
    return {
      id: row.email_id,
      folder: row.folder,
      uid: row.uid,
      seq: row.seq,
      messageId: row.message_id ?? undefined,
      inReplyTo: row.in_reply_to ?? undefined,
      references: safeJsonArray(row.references_json),
      threadId: row.thread_id ?? undefined,
      subject: row.subject,
      from: safeJsonArray(row.from_json),
      to: safeJsonArray(row.to_json),
      cc: safeJsonArray(row.cc_json),
      bcc: safeJsonArray(row.bcc_json),
      replyTo: safeJsonArray(row.reply_to_json),
      date: row.date ?? undefined,
      internalDate: row.internal_date ?? undefined,
      isRead: Boolean(row.is_read),
      isStarred: Boolean(row.is_starred),
      flags: safeJsonArray(row.flags_json),
      size: row.size ?? undefined,
      preview: row.preview ?? undefined,
      hasAttachments: Boolean(row.has_attachments),
      attachments: safeJsonArray(row.attachments_json),
      attachmentText: row.attachment_text ?? undefined,
      labels: safeJsonArray(row.labels_json),
      securityLevel: row.security_level ?? undefined,
      isAutomated: row.is_automated === null || row.is_automated === undefined ? undefined : Boolean(row.is_automated),
      deliveredTo: row.delivered_to ?? undefined,
    };
  }

  private toStatus(
    snapshot: SnapshotData,
    counts: { storedMessageCount: number; dedupedMessageCount: number; byFolder?: Map<string, number> },
  ): LocalIndexStatus {
    const mailboxMessages = this.buildMailboxMessages(snapshot);
    const threadCount = this.buildThreads(snapshot).length;
    const labelCount = new Set(
      mailboxMessages.flatMap((message) => message.normalizedLabels.map((label) => label.toLowerCase())),
    ).size;
    const ageMinutes = indexAgeMinutes(snapshot.updatedAt);

    return {
      path: this.dbPath,
      ownerEmail: snapshot.ownerEmail,
      updatedAt: snapshot.updatedAt,
      ageMinutes,
      staleThresholdMinutes: STALE_THRESHOLD_MINUTES,
      isStale: isIndexStale(ageMinutes),
      lastSyncAt: snapshot.updatedAt,
      indexFreshnessMinutes: ageMinutes,
      // Selectable folders the index has never synced: mail arriving there is invisible to
      // every index-backed tool until sync_emails({folder}) covers them (background sync
      // only covers PROTONMAIL_AUTO_SYNC_FOLDER, default "INBOX,Sent").
      unsyncedFolders: snapshot.folders
        .filter((folder) => !folder.noselect && !folder.flags?.some((flag) => flag.toLowerCase() === "\\noselect") && !snapshot.syncCheckpoints.some((checkpoint) => checkpoint.folder === folder.path))
        .map((folder) => folder.path),
      folderCount: snapshot.folders.length,
      labelCount,
      threadCount,
      storedMessageCount: counts.storedMessageCount,
      dedupedMessageCount: counts.dedupedMessageCount,
      syncCheckpoints: snapshot.syncCheckpoints,
      history: snapshot.syncCheckpoints.map((checkpoint) => {
        const indexedMessages = counts.byFolder?.get(checkpoint.folder) ?? 0;
        const serverMessages = checkpoint.total;
        return {
          folder: checkpoint.folder,
          indexedMessages,
          serverMessages,
          ...(serverMessages ? { percent: Math.min(100, Math.round((indexedMessages / serverMessages) * 100)) } : {}),
          // A folder with no messages has nothing to walk back through.
          historyComplete: checkpoint.strategy === "empty" || (checkpoint.backfilledToUid !== undefined && checkpoint.backfilledToUid <= 1),
        };
      }),
      folders: snapshot.indexedFolders,
    };
  }

  private buildMailboxMessages(snapshot: SnapshotData): MailboxMessage[] {
    const foldersByPath = new Map(snapshot.folders.map((folder) => [folder.path, folder]));
    const groups = new Map<string, Array<{ email: EmailSummary; folder?: FolderInfo }>>();

    for (const email of snapshot.messages) {
      const key = canonicalMessageKey(email);
      const group = groups.get(key) ?? [];
      group.push({ email, folder: foldersByPath.get(email.folder) });
      groups.set(key, group);
    }

    return sortEmailsByNewest(
      [...groups.entries()].map(([canonicalId, entries]) => {
        const primaryEntry = [...entries].sort((left, right) => locationScore(right) - locationScore(left))[0];
        const primary = primaryEntry.email;
        const primaryFolder = primaryEntry.folder;
        const locations: MailboxMessageLocation[] = entries.map(({ email, folder }) => ({
          emailId: email.id,
          folder: email.folder,
          uid: email.uid,
          labels: [...email.labels],
          specialUse: folder?.specialUse,
          isRead: email.isRead,
          isStarred: email.isStarred,
        }));

        return {
          ...primary,
          canonicalId,
          primaryEmailId: primary.id,
          threadKey: threadKeyForEmail(primary),
          mailboxRole: specialUseToRole(primaryFolder?.specialUse, primary.folder),
          normalizedLabels: [...new Set(entries.flatMap((entry) => normalizedMailboxLabelsFor(entry.email, entry.folder)))]
            .sort((left, right) => left.localeCompare(right)),
          locations: locations.sort((left, right) => right.uid - left.uid),
        };
      }),
    );
  }

  // threadKeys, when given, are the keys the whole index assigns (see loadThreadMap); they replace the
  // resolution below, which on a partial set of messages could land on a different key.
  private buildThreads(
    snapshot: SnapshotData,
    includeMessages = false,
    threadKeys?: Map<string, string>,
  ): Array<ThreadSummary | ThreadDetail> {
    const messages = this.assignResolvedThreadKeys(this.buildMailboxMessages(snapshot), snapshot.ownerEmail, threadKeys);
    const groups = new Map<string, MailboxMessage[]>();

    for (const message of messages) {
      const key = message.threadKey;
      const group = groups.get(key) ?? [];
      group.push(message);
      groups.set(key, group);
    }

    return [...groups.entries()]
      .map(([id, entries]) => {
        const sortedMessages = entries
          .map((message) => ({ message, time: new Date(message.internalDate || message.date || 0).getTime() }))
          .sort((left, right) => {
            if (left.time !== right.time) {
              return left.time - right.time;
            }
            return left.message.uid - right.message.uid;
          })
          .map((entry) => entry.message);

        const summary = summarizeThread(id, sortedMessages);

        if (!includeMessages) {
          return summary;
        }

        return {
          ...summary,
          messages: sortedMessages,
        };
      })
      .map((thread) => ({ thread, time: new Date(thread.latestDate || 0).getTime() }))
      .sort((left, right) => {
        if (right.time !== left.time) {
          return right.time - left.time;
        }
        return left.thread.subject.localeCompare(right.thread.subject);
      })
      .map((entry) => entry.thread);
  }

  private assignResolvedThreadKeys(
    messages: MailboxMessage[],
    ownerEmail?: string,
    knownKeys?: Map<string, string>,
  ): MailboxMessage[] {
    const byCanonicalId = new Map(messages.map((message) => [message.canonicalId, message]));
    const byMessageId = new Map(
      messages.flatMap((message) => {
        const normalized = normalizeMessageId(message.messageId);
        return normalized ? [[normalized, message] as const] : [];
      }),
    );
    const resolvedKeys = new Map<string, string>();

    const resolveThreadKey = (message: MailboxMessage, stack = new Set<string>()): string => {
      if (resolvedKeys.has(message.canonicalId)) {
        return resolvedKeys.get(message.canonicalId) as string;
      }

      if (message.threadId?.trim()) {
        const direct = `imap:${message.threadId.trim()}`;
        resolvedKeys.set(message.canonicalId, direct);
        return direct;
      }

      if (stack.has(message.canonicalId)) {
        const fallback = fallbackThreadKey(message, ownerEmail);
        resolvedKeys.set(message.canonicalId, fallback);
        return fallback;
      }

      stack.add(message.canonicalId);

      const referenceCandidates = [
        normalizeMessageId(message.inReplyTo),
        ...[...extractMessageIdList(message.references)].reverse(),
      ].filter((value): value is string => Boolean(value));

      for (const parentId of referenceCandidates) {
        const parent = byMessageId.get(parentId) ?? byCanonicalId.get(parentId);
        if (parent && parent.canonicalId !== message.canonicalId) {
          const resolved = resolveThreadKey(parent, stack);
          resolvedKeys.set(message.canonicalId, resolved);
          stack.delete(message.canonicalId);
          return resolved;
        }
      }

      const syntheticReferenceRoot = extractMessageIdList(message.references)[0] || normalizeMessageId(message.inReplyTo);
      if (syntheticReferenceRoot) {
        const synthetic = `ref:${syntheticReferenceRoot}`;
        resolvedKeys.set(message.canonicalId, synthetic);
        stack.delete(message.canonicalId);
        return synthetic;
      }

      const fallback = fallbackThreadKey(message, ownerEmail);
      resolvedKeys.set(message.canonicalId, fallback);
      stack.delete(message.canonicalId);
      return fallback;
    };

    return messages.map((message) => ({
      ...message,
      threadKey: knownKeys?.get(message.canonicalId) ?? resolveThreadKey(message),
    }));
  }

  private readLastSyncAt(db: Database.Database): string | undefined {
    const row = db.prepare(`SELECT value FROM metadata WHERE key = 'updatedAt'`).get() as { value: string } | undefined;
    return row?.value || undefined;
  }

  private indexFreshnessFields(lastSyncAt?: string): {
    lastSyncAt?: string;
    indexFreshnessMinutes?: number;
    stale?: true;
  } {
    if (!lastSyncAt) {
      return {};
    }
    const freshnessMs = Date.now() - new Date(lastSyncAt).getTime();
    const indexFreshnessMinutes = Math.max(0, Math.round(freshnessMs / 60_000));
    return {
      lastSyncAt,
      indexFreshnessMinutes,
      ...(indexFreshnessMinutes > STALE_WARNING_MINUTES ? { stale: true as const } : {}),
    };
  }

  // Waits for any queued snapshot write, then releases the SQLite handle (and
  // checkpoints the WAL). Called on server shutdown; also lets Windows delete the
  // db file, which it refuses to do while a handle is open. Safe to call twice.
  async close(): Promise<void> {
    await this.snapshotQueue.catch(() => undefined);
    this.closeDb();
  }

  private closeDb(): void {
    if (this.db) {
      this.db.close();
      this.db = undefined;
      this.initialized = false;
      this.threadMapCache = undefined;
    }
  }
}
