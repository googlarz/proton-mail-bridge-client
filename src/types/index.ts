export interface ProtonConnectionConfig {
  host: string;
  port: number;
  secure: boolean;
  /**
   * True when `secure` was set on purpose (PROTONMAIL_SMTP_SECURE, or smtpSecure on an account). Without it the SMTP
   * service starts with implicit TLS and, if the port answers in plaintext (Bridge's STARTTLS mode), switches once.
   */
  secureExplicit?: boolean;
  username: string;
  password: string;
}

// One configured Proton address: either the primary account (from
// PROTONMAIL_USERNAME/PASSWORD, matching ProtonMailConfig.imap/smtp/dataDir exactly)
// or an additional address on the same Proton account, exposed by Bridge's Split
// Addresses feature as its own IMAP/SMTP login. `slug` is a stable, filesystem- and
// email-id-safe identifier derived from `address` — see slugifyAccountAddress().
export interface AccountConfig {
  address: string;
  slug: string;
  imap: ProtonConnectionConfig;
  smtp: ProtonConnectionConfig;
  dataDir: string;
  // Overrides PROTONMAIL_AUTO_SYNC_FOLDER for this account (folder names differ between accounts).
  autoSyncFolder?: string;
}

export interface ProtonMailConfig {
  smtp: ProtonConnectionConfig;
  imap: ProtonConnectionConfig;
  dataDir: string;
  debug: boolean;
  cacheEnabled: boolean;
  analyticsEnabled: boolean;
  autoSync: boolean;
  syncInterval: number;
  runtime: ProtonRuntimeConfig;
  // accounts[0] is always the primary account, identical to the top-level
  // imap/smtp/dataDir above — every account (primary and additional) is reachable
  // uniformly through this list. Additional accounts come from PROTONMAIL_ACCOUNTS_JSON.
  accounts: AccountConfig[];
}

export interface EmailAddress {
  name?: string;
  address?: string;
}

export interface EmailAttachmentInput {
  filename: string;
  content: string;
  contentType?: string;
  cid?: string;
  contentDisposition?: string;
  /** The file this attachment was read from (attachmentPaths); informational, shown in previews and approval questions. */
  sourcePath?: string;
}

// "waking" is a brief transitional claim state — see SnoozeService.wake()'s
// comment for why the network move happens outside any lock, between the
// two writes that set and clear it.
export type SnoozeStatus = "pending" | "waking" | "woken" | "canceled" | "failed";

export interface SnoozeRecord {
  id: string;
  createdAt: string;
  wakeAt: string;
  status: SnoozeStatus;
  originalFolder: string;
  // The email's current composite id — updates on every move (snooze-out,
  // wake, or cancel-restore) since IMAP UIDs change when a message moves.
  currentEmailId: string;
  // Read from the snooze folder before the first move back, so a move whose answer was lost can be found again.
  messageId?: string;
  wokenAt?: string;
  /** When a record without a completion time of its own ended; retention counts from here. */
  closedAt?: string;
  failureReason?: string;
  // Why waking did not move anything although it did not fail.
  note?: string;
  // Consecutive failed wake attempts. After MAX_WAKE_FAILURES, status flips
  // to the terminal "failed" instead of retrying every 15s forever.
  failureCount?: number;
  // The PID that claimed this record into "waking" (see wake()) and when —
  // lets a second process's startup recovery tell "owner crashed" apart from
  // "owner is still alive and mid-wake" instead of assuming any "waking"
  // record found at startup is abandoned. Absent on records written before
  // this field existed; see SnoozeService.recoverInterruptedWakes for how
  // that's handled conservatively.
  ownerPid?: number;
  claimedAt?: string;
}

export interface EmailTemplateRecord {
  id: string;
  name: string;
  subject: string;
  body: string;
  isHtml: boolean;
  variables: string[];
  createdAt: string;
}

export type DeliveryQueueKind = "undo_send" | "scheduled_send";
// "sending" is a short-lived claim state: set under the lock right before the
// SMTP call so cancel() and overlapping checkDue() passes can never act on an
// item that's already in flight. A "sending" record found at startup means
// the previous process died mid-send; it is never auto-resent (outcome
// unknown) — see DeliveryQueueService.recoverInterruptedSends.
export type DeliveryQueueStatus = "pending" | "sending" | "sent" | "canceled" | "failed";

export interface DeliveryQueueRecord {
  id: string;
  kind: DeliveryQueueKind;
  createdAt: string;
  sendAt: string;
  status: DeliveryQueueStatus;
  payload: SendEmailInput;
  sentAt?: string;
  /** When a failed or canceled record ended; retention counts from here. */
  closedAt?: string;
  sentMessageId?: string;
  failureReason?: string;
  // A "failed" send that may nevertheless have been delivered: check the Sent folder; never resend it unasked.
  outcomeUnknown?: boolean;
  // Set only for kind:"scheduled_send" entries created from schedule_draft —
  // lets send_draft detect and refuse a still-pending scheduled send for the
  // same draft, instead of firing a second, independent send. See the
  // schedule_draft/send_draft handlers.
  sourceDraftId?: string;
  // Slug of the account whose draft store holds sourceDraftId, when that differs from
  // the account that sends it (update_draft(from: <other account>) then schedule_draft:
  // the draft lives in one account's store, the send goes out through another's SMTP).
  // Absent = the queue owner's own draft store.
  sourceDraftStoreSlug?: string;
  // The PID that claimed this record into "sending" (see checkDue()) and
  // when — lets a second process's startup recovery tell "owner crashed"
  // apart from "owner is still alive and mid-send" instead of assuming any
  // "sending" record found at startup is abandoned. Absent on records
  // written before this field existed; see
  // DeliveryQueueService.recoverInterruptedSends for how that's handled
  // conservatively.
  ownerPid?: number;
  claimedAt?: string;
}

export interface SendEmailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  isHtml?: boolean;
  /** Pre-rendered HTML body. When set, sent as multipart/alternative with `body` as plain-text fallback. */
  htmlBody?: string;
  /** Override the display name in the From header without changing the address. */
  fromName?: string;
  /** Send as a different address than the configured Bridge login (e.g. an alias or additional address on the same Proton account). Proton's outgoing MTA accepts any address verified on the account regardless of which one Bridge is logged in as; an address not on the account is rejected by Proton at send time, not validated here. */
  from?: string;
  /** Strip scripts, event handlers, and remote image beacons before delivery. Defaults to true when body is HTML. */
  sanitizeHtml?: boolean;
  priority?: "high" | "normal" | "low";
  replyTo?: string;
  inReplyTo?: string;
  references?: string[];
  messageId?: string;
  attachments?: EmailAttachmentInput[];
  /** Request a read receipt (MDN) by adding a Disposition-Notification-To header pointing at the sender. Most mail clients ask the recipient before honoring it — this is a request, not a guarantee. */
  requestReadReceipt?: boolean;
  /** Append PROTONMAIL_SIGNATURE (if configured) to the body. Defaults to true. */
  appendSignature?: boolean;
  appendOutgoingNote?: boolean;
  /** A calendar message sent as an alternative part of the mail (an answer to an invitation uses method REPLY). */
  icalEvent?: { method: string; content: string };
  /** Extra headers, for example Auto-Submitted on an automatic reply. */
  headers?: Record<string, string>;
}

export interface EmailAttachmentSummary {
  id?: string;
  filename?: string;
  contentType?: string;
  size?: number;
  disposition?: string;
  part?: string;
  cid?: string;
  checksum?: string;
  isInline?: boolean;
  kind?: "document" | "image" | "calendar" | "signature" | "archive" | "message" | "text" | "other";
  isCalendarInvite?: boolean;
  isSignature?: boolean;
}

export interface EmailSummary {
  id: string;
  folder: string;
  uid: number;
  seq: number;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  subject: string;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  date?: string;
  internalDate?: string;
  isRead: boolean;
  isStarred: boolean;
  flags: string[];
  size?: number;
  preview?: string;
  // Message text beyond the preview, for the full-text index only (PROTONMAIL_INDEX_BODY_CHARS above its default).
  // Carried in memory from the IMAP service to recordSnapshot; never returned by a tool and not part of the cached
  // summary.
  indexText?: string;
  hasAttachments: boolean;
  attachments: EmailAttachmentSummary[];
  attachmentText?: string;
  labels: string[];
  // Whether the message carries bulk/automated-mail headers (List-Unsubscribe, List-Id,
  // Precedence: bulk/list/junk, Auto-Submitted, X-Auto-Response-Suppress). undefined means
  // the headers were not captured for this message (indexed before capture existed, or
  // fetched via a path without header data), so callers must fall back rather than assume.
  isAutomated?: boolean;
  /** Assessment of the full parsed message. Missing on old rows and metadata-only fetches. */
  securityLevel?: import("../utils/mail-security.js").SecurityLevel;
  /** Set when DMARC failed, or SPF failed and DKIM did not pass: nothing is sent in answer to it. Parsed messages only. */
  authFailed?: boolean;
  /** Set for a bounce or other mail with an empty Return-Path: it is never answered. Parsed messages only. */
  nullReturnPath?: boolean;
  // Which of the account's own addresses/aliases this message was actually delivered to
  // (from the Delivered-To header), for accounts with more than one address on the same
  // Proton Bridge login — all of which land in the same IMAP mailbox with no other way
  // to tell them apart. undefined means not captured (indexed before capture existed, or
  // fetched via a path without header data), not "no aliases configured".
  deliveredTo?: string;
}

export interface EmailDetail extends EmailSummary {
  text?: string;
  html?: string | false;
  // Values are usually string | string[], but a few headers (list, and any
  // future unrecognized structured header) are kept as nested objects rather
  // than flattened — see SimpleIMAPService.mapHeaderValue.
  headers: Record<string, unknown>;
}

export type DraftMode = "compose" | "reply" | "forward";
// "sending" is a transitional claim state between "draft" and "sent" — see
// DraftStoreService.claimForSending(). It exists so two concurrent send_draft
// calls (or a scheduled send racing a manual one) can't both observe "draft"
// and both dispatch via SMTP.
export type DraftStatus = "draft" | "sending" | "sent";

export interface DraftSendResult {
  messageId?: string;
  accepted: string[];
  rejected: string[];
  response: string;
}

export interface RemoteDraftRef {
  folder: string;
  uid?: number;
  emailId?: string;
  messageId?: string;
  syncedAt: string;
  // Set when upsertRemoteDraft's append of the new draft succeeded but
  // deleting the superseded old draft afterward failed — the new draft
  // above is still valid and should be recorded, but the old one may now
  // be an orphaned duplicate on the server that needs manual cleanup.
  staleDraftCleanupError?: string;
}

export interface DraftRecord {
  id: string;
  status: DraftStatus;
  mode: DraftMode;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  isHtml: boolean;
  priority?: "high" | "normal" | "low";
  replyTo?: string;
  /** Send as this address instead of the configured Bridge login when the draft is sent — see SendEmailInput.from. */
  from?: string;
  inReplyTo?: string;
  references?: string[];
  draftMessageId: string;
  attachments: EmailAttachmentInput[];
  sourceEmailId?: string;
  sourceMessageId?: string;
  notes?: string;
  remoteSyncState: "local_only" | "synced" | "sync_failed";
  remoteSyncError?: string;
  remoteDraft?: RemoteDraftRef;
  lastSendResult?: DraftSendResult;
}

export interface MailboxMessageLocation {
  emailId: string;
  folder: string;
  uid: number;
  labels: string[];
  specialUse?: string;
  isRead: boolean;
  isStarred: boolean;
}

export interface MailboxMessage extends EmailSummary {
  canonicalId: string;
  primaryEmailId: string;
  threadKey: string;
  mailboxRole: string;
  normalizedLabels: string[];
  locations: MailboxMessageLocation[];
}

export interface MailboxLabel {
  id: string;
  name: string;
  type: "folder" | "label" | "special_use";
  messageCount: number;
  unreadCount: number;
  threadCount: number;
  specialUse?: string;
}

export interface ThreadSummary {
  id: string;
  subject: string;
  messageCount: number;
  unreadCount: number;
  latestDate?: string;
  participants: EmailAddress[];
  normalizedLabels: string[];
  messageIds: string[];
}

export interface ThreadDetail extends ThreadSummary {
  messages: MailboxMessage[];
}

export interface ActionableThreadSummary extends ThreadSummary {
  latestEmailId?: string;
  latestPreview?: string;
  latestFrom: EmailAddress[];
  latestIsRead: boolean;
  latestIsStarred: boolean;
  latestHasAttachments: boolean;
  pendingOn: "you" | "them" | "unknown";
  score: number;
}

export type EmailAction =
  | "mark_read"
  | "mark_unread"
  | "star"
  | "unstar"
  | "archive"
  | "trash"
  | "restore"
  | "move"
  | "delete";

export interface BatchActionEntry {
  emailId: string;
  ok: boolean;
  action: EmailAction;
  result?: unknown;
  error?: string;
}

export interface BatchActionResult {
  action: EmailAction;
  total: number;
  succeeded: number;
  failed: number;
  results: BatchActionEntry[];
  // Ids that were never tried because continueOnError was false and an earlier id failed.
  notAttempted?: string[];
}

export interface AttachmentContentResult {
  emailId: string;
  attachment: EmailAttachmentSummary;
  text?: string;
  base64?: string;
  /** Where a save wrote the file (absolute). */
  outputPath?: string;
  /** Why a saved file, or a part of it, was not checked for instructions to an AI. */
  scanNote?: string;
  /** Bytes written by a save, and their SHA-256 (hex). */
  bytes?: number;
  sha256?: string;
}

export interface CitationSource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  provider?: string;
  snippet?: string;
  locator?: Record<string, unknown>;
}

export interface FolderInfo {
  path: string;
  name: string;
  delimiter: string;
  specialUse?: string;
  listed: boolean;
  subscribed: boolean;
  noselect?: boolean;
  flags: string[];
  messages?: number;
  unseen?: number;
  uidNext?: number;
}

export interface BulkMatchCriteria {
  from?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  isRead?: boolean;
  isStarred?: boolean;
  sizeLarger?: number;
  sizeSmaller?: number;
}

export interface BulkOperationResult {
  dryRun: boolean;
  total: number;
  succeeded: number;
  failed: number;
  notFound: number;
  results: Array<{
    uid: number;
    emailId: string;
    ok: boolean;
    error?: string;
    notApplied?: string[];
    /** bulk_move: where the message is now (absent when the server gave no new UID). */
    targetEmailId?: string;
    /** The destination already held this message, so it was not moved (see `note`). */
    alreadyInTarget?: true;
    note?: string;
  }>;
  /** Set on a real run that recorded undo data (see UndoSummary). */
  undo?: UndoSummary;
}

/** What a bulk operation tells its caller about undoing it. */
export interface UndoSummary {
  undoId: string;
  expiresAt: string;
  /** Messages undo_plan can put back, and changes it cannot (a permanent delete, a forward). */
  reversible: number;
  irreversible: number;
  note?: string;
}

export interface SenderFrequency {
  address: string;
  name?: string;
  count: number;
  direction: "received" | "self";
}

export interface GetEmailsInput {
  folder?: string;
  limit?: number;
  offset?: number;
  beforeUid?: number;
  sortByUid?: "asc" | "desc";
  includeSnippet?: boolean;
}

export interface SearchEmailsInput {
  query?: string;
  folder?: string;
  label?: string;
  threadId?: string;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  senderDomain?: string;
  subject?: string;
  hasAttachment?: boolean;
  attachmentName?: string;
  isRead?: boolean;
  isStarred?: boolean;
  mailboxRole?: string;
  dateFrom?: string;
  dateTo?: string;
  limit?: number;
  includeSnippet?: boolean;
  sizeLarger?: number;
  sizeSmaller?: number;
  listId?: string;
  messageId?: string;
}

export interface SyncEmailsInput {
  folder?: string;
  full?: boolean;
  limitPerFolder?: number;
  includeAttachmentText?: boolean;
  checkpoints?: Record<string, MailboxSyncCheckpoint>;
  // Epoch ms after which no further folder is started (a folder in flight always finishes).
  deadlineAt?: number;
  // Called after each folder is collected. When set, collected emails are handed to the
  // callback (so the caller can commit them) instead of accumulating in the return value.
  onFolderCollected?: (batch: { folder: string; checkpoint: MailboxSyncCheckpoint; emails: EmailSummary[] }) => Promise<void>;
}

// What this server changed in one folder, as the IMAP server confirmed it. Handed from the IMAP service to the local index.
export interface MailboxChange {
  folder: string;
  uidValidity?: string;
  // The flags these messages have now.
  flags?: Array<{ uid: number; flags: string[] }>;
  // Messages that are no longer in the folder, and where they went if they were moved and the new UIDs are known.
  removed?: number[];
  movedTo?: { folder: string; uidValidity?: string; uids?: Map<number, number> };
}

export interface MailboxSyncCheckpoint {
  folder: string;
  uidValidity?: string;
  uidNext?: number;
  highestUid?: number;
  lastSyncAt?: string;
  lastFullSyncAt?: string;
  strategy?: "empty" | "recent" | "full" | "incremental" | "incremental_window";
  changed?: boolean;
  fetched?: number;
  total?: number;
  // The UID range actually re-scanned by this call — used to scope
  // expunge-detection to that range instead of the whole folder (a "full"
  // sync only ever fetches a bounded window, never the whole folder in one
  // call, so it must never treat UIDs outside its own window as expunged).
  rangeStartUid?: number;
  rangeEndUid?: number;
  // Lowest UID reached so far by repeated full:true backfill calls on this
  // folder. Persisted so each subsequent full sync continues one window
  // further back in history instead of re-fetching the same newest window
  // forever.
  backfilledToUid?: number;
  // True when this sync's "empty" strategy came from the server genuinely
  // reporting exists === 0 on a successful SELECT (not from a missing/failed
  // uidNext) — tells the local index it's safe to purge every previously-
  // indexed message for this folder, since the mailbox is confirmed empty.
  folderObservedEmpty?: boolean;
  // Highest UID reached so far by an in-progress incremental catch-up, i.e.
  // when the gap between the checkpoint and the mailbox's current top UID
  // exceeds the configured limit (e.g. after a long time offline or a large
  // mail import). Persisted so each subsequent incremental sync continues
  // forward from here instead of re-planning a UID range spanning the whole
  // gap in one call. Cleared (undefined) once the gap has been fully closed.
  incrementalResumeUid?: number;
  // Result of a flags-only pass over the whole folder (UID FETCH 1:* (FLAGS)): every UID the server still has,
  // and which of them are unseen / flagged. The local index applies it to rows outside the sync window, so read
  // state stays accurate for old mail and messages removed on the server are dropped. Carried in memory from
  // the IMAP service to recordSnapshot; never persisted.
  flagSweep?: { present: number[]; unseen: number[]; flagged: number[] };
  // When reading the folder began (ms), so that the index can tell which of the server's own changes came later.
  // In memory only, like flagSweep.
  readAt?: number;
}

export interface LocalIndexStatus {
  path: string;
  ownerEmail?: string;
  updatedAt?: string;
  ageMinutes?: number;
  staleThresholdMinutes: number;
  isStale: boolean;
  lastSyncAt?: string;
  indexFreshnessMinutes?: number;
  unsyncedFolders: string[];
  folderCount: number;
  labelCount: number;
  threadCount: number;
  storedMessageCount: number;
  dedupedMessageCount: number;
  syncCheckpoints: MailboxSyncCheckpoint[];
  // How much of each synced folder is in the index. A long first sync of a big mailbox reads as "stuck" without it.
  history: Array<{ folder: string; indexedMessages: number; serverMessages?: number; percent?: number; historyComplete: boolean }>;
  folders: Array<{
    path: string;
    messages?: number;
    unseen?: number;
    specialUse?: string;
    lastIndexedAt?: string;
    lastIndexedCount?: number;
  }>;
}

export type SafetyMode = "read-only" | "drafts" | "assisted" | "full";

export interface ProtonRuntimeConfig {
  /** PROTONMAIL_APPROVAL: who may confirm a gated action. Unset is "off": the model's `confirmed: true` counts. */
  approval?: "off" | "elicit" | "require";
  approvalTimeoutSeconds?: number;
  /** PROTONMAIL_DELEGATION: whether a delegation grant (made with the CLI) can stand in for the approval of a send it covers. Unset is "off". */
  delegation?: "off" | "on";
  /** The PROTONMAIL_MODE preset the flags below started from, when one was set. */
  mode?: SafetyMode;
  readOnly: boolean;
  allowSend: boolean;
  allowRemoteDraftSync: boolean;
  allowedActions: EmailAction[];
  startupSync: boolean;
  autoSyncFolder?: string;
  autoSyncFull: boolean;
  autoSyncLimitPerFolder: number;
  idleWatchEnabled: boolean;
  idleMaxSeconds: number;
  confirmDestructive: boolean;
  allowEmptyFolder: boolean;
  restrictOutboundToSelf: boolean;
  allowFileDownloadDir?: string;
  /** allowFileDownloadDir when it is the folder the user chose when asked, not the environment setting. */
  rememberedDownloadDir?: string;
  /** Folder outgoing attachments may be read from (PROTONMAIL_ALLOW_ATTACH_DIR). Unset: attachmentPaths is refused. */
  allowAttachDir?: string;
  /** Most bytes of attachments on one message (PROTONMAIL_MAX_ATTACHMENT_BYTES, default 25 MiB). */
  maxAttachmentBytes?: number;
  /** Proton Drive folder name suggested in the large-file recipe (PROTONMAIL_DRIVE_FOLDER, default "Mail"). A hint in messages only; it grants nothing. */
  driveFolder?: string;
  maxInlineBytes: number;
  /** PEM file with Bridge's certificate (PROTONMAIL_TLS_CA_FILE): trusted for a Bridge reached by a name other than localhost. */
  tlsCaFile?: string;
  /** Host names whose certificate is not verified, like localhost (PROTONMAIL_TLS_INSECURE_HOSTS). */
  tlsInsecureHosts?: string[];
  // Shorten very long links in Markdown bodies to host/… (PROTONMAIL_SHORTEN_LINKS); links to unsubscribe, confirm, reset and the like are kept.
  shortenLinks?: boolean;
  /** Size limit in MB for PDF text extraction in get_attachment_text (PROTONMAIL_PDF_MAX_MB, default 10). */
  pdfMaxMb?: number;
  /** Pages read from a PDF before the text is cut off (PROTONMAIL_PDF_MAX_PAGES, default 50). */
  pdfMaxPages?: number;
  /** OCR program for images and image-only PDF pages in get_attachment_text (PROTONMAIL_OCR_COMMAND, e.g. tesseract). Unset: no OCR. */
  ocrCommand?: string;
  /** Chrome, Chromium, Edge or Brave program for export_email format "pdf" (PROTONMAIL_PDF_BROWSER). Unset: the standard install paths. */
  pdfBrowser?: string;
  /** Also index the text of PDF, DOCX, XLSX and PPTX attachments for search_indexed_emails (PROTONMAIL_INDEX_ATTACHMENTS, default false). */
  indexAttachments?: boolean;
  /** Characters of each message's text kept in the local index for full-text search (PROTONMAIL_INDEX_BODY_CHARS, default 220 = the preview only, at most 20000). Changing it rebuilds the index. */
  indexBodyChars?: number;
  /** Most triage plans kept (PROTONMAIL_MAX_TRIAGE_PLANS, default 200). Applied plans are never dropped to make room. */
  maxTriagePlans?: number;
  opDelayMs: number;
  // Undo-send window: 0 disables (send immediately, current default behavior).
  // When >0, send_email queues instead of sending immediately, cancelable via
  // cancel_send until the window elapses. See DeliveryQueueService's own
  // caveat: this only fires while the server process stays alive.
  sendDelaySeconds: number;
  /** Local embedding endpoint for semantic search over the index (PROTONMAIL_EMBEDDINGS_URL); absent = off. */
  embeddings?: EmbeddingsConfig;
}

export interface EmbeddingsConfig {
  url: string;
  /** Request shape: Ollama's /api/embed or an OpenAI-compatible /v1/embeddings. */
  api: "ollama" | "openai";
  model: string;
  /** PROTONMAIL_EMBEDDINGS_ALLOW_REMOTE: a host other than this machine may receive mail text. */
  allowRemote: boolean;
}

export interface BackgroundSyncStatus {
  enabled: boolean;
  // Several server instances can share one data directory; only one runs the background sync and IDLE watch.
  // False here means another instance holds that job and this one serves tools from the index.
  leader?: boolean;
  running: boolean;
  intervalMinutes: number;
  folder?: string;
  full: boolean;
  limitPerFolder: number;
  startupSync: boolean;
  idleEnabled: boolean;
  idleWatching: boolean;
  idleMaxSeconds: number;
  lastRunAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  lastIdleAt?: string;
  lastIdleChangeAt?: string;
  lastIdleEventCount?: number;
  lastIdleError?: string;
  lastFailureKind?: "auth" | "transient";
  lastFailureMessage?: string;
  backoffUntil?: string;
  nextRunAt?: string;
}

export interface ContactStats {
  address: string;
  name?: string;
  incoming: number;
  outgoing: number;
  totalMessages: number;
  lastContactAt?: string;
}

export interface VolumeTrendPoint {
  date: string;
  count: number;
  unreadCount: number;
  starredCount: number;
  attachmentCount: number;
}

export interface LogEntry {
  timestamp: string;
  level: "debug" | "info" | "warn" | "error";
  context?: string;
  message: string;
  data?: unknown;
}

export interface AuditEntry {
  timestamp: string;
  tool: string;
  status: "success" | "error";
  durationMs?: number;
  input?: unknown;
  result?: unknown;
  error?: string;
  // Hash chain, set by AuditService.record(); entries written before the chain existed have none of these.
  seq?: number;
  prevHash?: string;
  hash?: string;
  chainStart?: true;
}
