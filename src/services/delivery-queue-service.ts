import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { readRegularFile } from "../utils/regular-file.js";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DeliveryQueueKind, DeliveryQueueRecord, DraftRecord, ProtonMailConfig, SendEmailInput } from "../types/index.js";
import { ensureAccountIdentityMatches } from "../utils/account-identity.js";
import { isFromEarlierRun, isProcessAlive, withFileLock } from "../utils/file-lock.js";
import { ensureOutboundRecipientsAllowed, ensureSendAllowed } from "../utils/runtime-policy.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { isFileNotFound, setAsideCorruptStore } from "../utils/corrupt-store.js";
import { logger, type Logger } from "../utils/logger.js";
import { withTimeout } from "../utils/helpers.js";
import { sendOutcomeIsUnknown, SMTPService } from "./smtp-service.js";
import type { DraftStoreService } from "./draft-store-service.js";
import { ownRecord } from "../utils/own-record.js";
import type { EventSink } from "./event-log-service.js";

const SEND_ITEM_TIMEOUT_MS = 30_000;
// How long a terminal (sent/failed) record is kept before checkDue() prunes
// it — otherwise this JSON file grows without bound for the lifetime of the
// account, since nothing else ever removes a record.
const TERMINAL_RECORD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// How stale a "sending" record's claim must be before recoverInterruptedSends
// will reclaim it even though its owner PID looks alive (or can't be
// determined) — guards against PID reuse: the original owner exited and,
// after enough time, the OS handed that same PID to an unrelated process
// (see file-lock.ts's isStale for the identical reasoning). Generous relative
// to SEND_ITEM_TIMEOUT_MS, since a live owner should resolve "sending" within
// that bound.
const RECOVERY_STALE_MS = 5 * 60 * 1000;

// Local, persistent send queue shared by undo-send (seconds-long hold) and
// scheduled-send (minutes/hours/days out). Mirrors DraftStoreService's
// persistence pattern: atomic temp+rename writes, corrupted-file backup
// instead of silent data loss, orphaned .tmp cleanup, in-process lock.
//
// IMPORTANT CAVEAT (see PR #8 / the exit-on-stdin-close fix): this is a
// stdio MCP server that exits as soon as its client disconnects. A queued
// item only fires while the server process is alive. If the app wasn't
// open at sendAt, the item fires on the NEXT server start (checkDue() runs
// once at startup to catch up) — not necessarily anywhere near the
// originally requested time. Every caller-facing surface (tool descriptions,
// enqueue's return value) must say so plainly; this is not a reliable
// scheduler, it's best-effort tied to the app being open.

interface DeliveryQueueFile {
  version: number;
  items: Record<string, DeliveryQueueRecord>;
}

function createEmptyStore(): DeliveryQueueFile {
  return { version: 1, items: {} };
}

// Whether the draft would still go out as the message queued from it (notes and sync bookkeeping do not count).
function isSameMessage(draft: DraftRecord, payload: SendEmailInput): boolean {
  const content = (message: DraftRecord | SendEmailInput) => [
    message.to,
    message.cc ?? [],
    message.bcc ?? [],
    message.subject,
    message.body,
    Boolean(message.isHtml),
    message.priority,
    message.replyTo || undefined,
    message.from || undefined,
    message.inReplyTo || undefined,
    message.references ?? [],
    message.attachments ?? [],
  ];
  return isDeepStrictEqual(content(draft), content(payload));
}

const CHECK_INTERVAL_MS = 15_000;

export class DeliveryQueueService {
  private readonly queuePath: string;
  private _lock: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private status: "stopped" | "starting" | "retrying" | "running" = "stopped";
  private generation = 0;
  private retryMs = 1000;
  private identityChecked = false;
  // Optional — set via setDraftStore() right after construction in
  // index.ts's wiring. Lets checkDue() close the loop back to the draft that
  // originated a scheduled_send record when it fires, instead of leaving the
  // draft's own status stuck at "draft" forever after real delivery (see
  // checkDue()'s success path below).
  private draftStore?: DraftStoreService;
  private draftStoreResolver?: (slug: string) => DraftStoreService | undefined;

  private readonly sendTimeoutMs: number;

  constructor(
    private readonly config: ProtonMailConfig,
    private readonly smtpService: SMTPService,
    private readonly log: Logger = logger,
    options: { sendTimeoutMs?: number } = {},
  ) {
    this.queuePath = join(this.config.dataDir, "delivery-queue.json");
    this.sendTimeoutMs = options.sendTimeoutMs ?? SEND_ITEM_TIMEOUT_MS;
  }

  private emitEvent: EventSink = () => {};

  /** Where a send that went out or failed is reported (the account's event log). */
  setEventSink(sink: EventSink): void {
    this.emitEvent = sink;
  }

  setDraftStore(draftStore: DraftStoreService): void {
    this.draftStore = draftStore;
  }

  // Resolves a draft store by account slug, for records whose source draft lives in a
  // different account's store than this queue's own (see sourceDraftStoreSlug).
  setDraftStoreResolver(resolver: (slug: string) => DraftStoreService | undefined): void {
    this.draftStoreResolver = resolver;
  }

  private sourceDraftStoreFor(record: DeliveryQueueRecord): DraftStoreService | undefined {
    if (record.sourceDraftStoreSlug && this.draftStoreResolver) {
      return this.draftStoreResolver(record.sourceDraftStoreSlug) ?? this.draftStore;
    }
    return this.draftStore;
  }

  getStatus() {
    return this.status;
  }

  async start(): Promise<void> {
    if (this.status === "running" || this.status === "starting") return;
    if (this.timer) clearTimeout(this.timer);
    const generation = ++this.generation;
    this.status = "starting";
    // A "sending" record left over from a process that died mid-send has an
    // unknown outcome — resolve those before the catch-up pass can touch
    // anything, so we never guess and double-send.
    try {
      await this.recoverInterruptedSends();
    } catch (error) {
      if (generation !== this.generation) return;
      this.status = "retrying";
      this.timer = setTimeout(() => {
        void this.start().catch((retryError) => this.log.error("Queue recovery failed", "DeliveryQueueService", retryError));
      }, this.retryMs);
      this.timer.unref?.();
      this.retryMs = Math.min(this.retryMs * 2, CHECK_INTERVAL_MS);
      throw error;
    }
    // A stop or restart during recovery invalidates this loop.
    if (generation !== this.generation) return;
    this.status = "running";
    this.retryMs = 1000;
    // Catch-up pass immediately, then check periodically. Fire-and-forget,
    // but guarded: an unhandled rejection here (e.g. a file-lock acquisition
    // timeout) would otherwise propagate to index.ts's global handler and
    // take down the whole server over one bad tick.
    void this.checkDue().catch((error) => this.log.error("checkDue failed", "DeliveryQueueService", error));
    this.scheduleNext(generation);
  }

  stop(): void {
    this.generation++;
    this.status = "stopped";
    this.retryMs = 1000;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleNext(generation: number): void {
    if (generation !== this.generation) return;
    this.timer = setTimeout(() => {
      // .catch() before .finally() so a rejection (e.g. a lock-acquire
      // timeout) is swallowed here — logged, not left to become an unhandled
      // rejection — while .finally() still always re-arms the next tick.
      void this.checkDue()
        .catch((error) => this.log.error("checkDue failed", "DeliveryQueueService", error))
        .finally(() => this.scheduleNext(generation));
    }, CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  async enqueue(
    payload: SendEmailInput,
    sendAt: string,
    kind: DeliveryQueueKind,
    sourceDraftId?: string,
    sourceDraftStoreSlug?: string,
  ): Promise<DeliveryQueueRecord> {
    const record: DeliveryQueueRecord = {
      id: randomUUID(),
      kind,
      createdAt: new Date().toISOString(),
      sendAt,
      status: "pending",
      payload,
      ...(sourceDraftId ? { sourceDraftId } : {}),
      ...(sourceDraftId && sourceDraftStoreSlug ? { sourceDraftStoreSlug } : {}),
    };
    await this.withLock(async () => {
      const store = await this.loadUnlocked();
      // Found live: schedule_draft's own duplicate-scheduling guard read
      // list() and checked for an existing pending record for this draft
      // BEFORE calling enqueue() — a classic read-then-write TOCTOU race.
      // Two concurrent schedule_draft calls for the same draft (double-click,
      // a client retry, two agents racing) could both observe "no existing
      // pending schedule" and both enqueue, producing two independent
      // pending records for one draft. The check now happens here, under the
      // same lock as the write, against the just-loaded store state — so
      // only one of two racing enqueue() calls can ever see no existing
      // record. Mirrors send_draft's own "already has a pending scheduled
      // send" message for consistency.
      if (sourceDraftId) {
        const existing = Object.values(store.items).find(
          (item) => item.sourceDraftId === sourceDraftId && item.status === "pending",
        );
        if (existing) {
          throw new Error(
            `This draft already has a pending scheduled send (id ${existing.id}, sendAt ${existing.sendAt}). Scheduling it again would deliver it twice. Cancel the existing one with cancel_send first if you want a different sendAt.`,
          );
        }
      }
      store.items[record.id] = record;
      await this.save(store);
    });
    return record;
  }

  async cancel(id: string): Promise<{ id: string; canceled: boolean; status: string }> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const record = ownRecord(store.items, id);
      if (!record) {
        throw new Error(`Queued send not found for id ${id}`);
      }
      if (record.status !== "pending") {
        return { id, canceled: false, status: record.status };
      }
      record.status = "canceled";
      record.closedAt = new Date().toISOString();
      await this.save(store);
      return { id, canceled: true, status: record.status };
    });
  }

  async get(id: string): Promise<DeliveryQueueRecord> {
    const store = await this.load();
    const record = ownRecord(store.items, id);
    if (!record) {
      throw new Error(`Queued send not found for id ${id}`);
    }
    return record;
  }

  async list(): Promise<DeliveryQueueRecord[]> {
    const store = await this.load();
    return Object.values(store.items).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  // Sends every pending item whose sendAt has passed. Safe to call repeatedly,
  // and safe to run concurrently with another checkDue() pass (e.g. an
  // overlapping catch-up + timer tick) or a cancel(): each item is first
  // *claimed* — flipped from "pending" to "sending" under the lock — and
  // only the caller that wins the claim proceeds to send it. cancel() and a
  // second checkDue() both see "sending" (not "pending") and leave it alone,
  // so a send already in flight can no longer be reported as canceled while
  // it actually goes out, and no item can be sent twice.
  async checkDue(): Promise<{ sent: number; failed: number }> {
    const now = Date.now();
    const dueIds = (await this.list())
      .filter((item) => item.status === "pending" && new Date(item.sendAt).getTime() <= now)
      .map((item) => item.id);

    let sent = 0;
    let failed = 0;
    for (const id of dueIds) {
      const claimed = await this.withLock(async () => {
        const store = await this.loadUnlocked();
        const record = ownRecord(store.items, id);
        if (record?.status !== "pending") return undefined;
        record.status = "sending";
        // Tag the claim with this process's identity — see the ownerPid
        // comment on DeliveryQueueRecord and recoverInterruptedSends() below
        // for why a second process's startup recovery needs this to avoid
        // stomping on a still-live send.
        record.ownerPid = process.pid;
        record.claimedAt = new Date().toISOString();
        await this.save(store);
        return record;
      });
      if (!claimed) continue;

      // Found live: this scheduled send's own queue record was claimed
      // ("pending" -> "sending") above, but the DRAFT it came from stayed
      // "draft" until AFTER SMTP had already succeeded — draftStore's own
      // claimForSending() call used to live down in the success branch. That
      // left a real window, for however long SMTP takes, where a concurrent
      // manual send_draft on the same draft saw nothing blocking it, claimed
      // the draft itself, and sent it too: two SMTP deliveries for one
      // draft. The draft is now claimed BEFORE calling SMTP, mirroring
      // exactly how send_draft's own handler in index.ts already does it —
      // claim, then send, with a revert on failure — so the two paths race
      // on the same lock instead of racing past each other.
      // Stays undefined when the draft was edited after scheduling: the snapshot still goes out, the newer text stays an
      // unsent draft.
      let claimedDraft: Awaited<ReturnType<DraftStoreService["claimForScheduledSend"]>>;
      const draftStore = this.sourceDraftStoreFor(claimed);
      if (claimed.sourceDraftId && draftStore) {
        try {
          claimedDraft = await draftStore.claimForScheduledSend(claimed.sourceDraftId, (draft) => isSameMessage(draft, claimed.payload));
        } catch (draftClaimError) {
          // Someone else — most likely a manual send_draft — already claimed
          // or sent this draft first. This scheduled fire lost the race:
          // sending now would duplicate whatever the other path already did
          // or is doing, so this item must NOT proceed to SMTP. Its queue
          // record did win its own claim above, though, so it can't be left
          // "sending" forever either. There's no queue status that means
          // "skipped, not actually a failure" — reusing "failed" (like the
          // ambiguous-timeout case below already does) with a message that
          // says plainly this was a lost race, not a delivery failure, is
          // the least surprising fit: callers checking list_scheduled_sends
          // see the item resolved rather than stuck, and the message makes
          // clear no email was sent along this path.
          this.log.warn(
            "Scheduled send's source draft was already claimed or sent via another path — skipping this queued item without calling SMTP",
            "DeliveryQueueService",
            { id, draftId: claimed.sourceDraftId, error: draftClaimError },
          );
          await this.withLock(async () => {
            const store = await this.loadUnlocked();
            const record = ownRecord(store.items, id);
            if (record && record.status === "sending") {
              record.status = "failed";
              record.failureReason =
                "Skipped: the source draft was already sent (or is being sent) via another path, most likely a manual send_draft call that won the race. This scheduled send did not call SMTP and did not deliver a duplicate.";
              await this.save(store);
              this.emitEvent({ type: "send.failed", refId: id, subject: record.payload.subject, detail: record.failureReason, key: `send.failed:${id}` });
            }
          });
          failed += 1;
          continue;
        }
      }

      // Set the moment SMTP confirms delivery. Everything after that point is
      // persistence, and a persistence failure must never be handled like a failed
      // send (which reverts the draft to resendable and marks the record "failed").
      let delivered = false;
      // Only an error out of the SMTP call can leave the delivery in doubt; a policy refusal before it cannot.
      let smtpStarted = false;
      try {
        // Runtime policy (allowSend/readOnly/restrictOutboundToSelf) is only
        // checked at enqueue time by the tool handler — re-check it here too,
        // since the server may have been restarted under different policy
        // (e.g. locked to read-only) since the item was queued.
        ensureSendAllowed(this.config.runtime);
        ensureOutboundRecipientsAllowed(
          this.config.runtime,
          this.config.smtp.username,
          [...claimed.payload.to, ...(claimed.payload.cc ?? []), ...(claimed.payload.bcc ?? [])],
        );

        // No bound here used to mean one wedged send (e.g. a stalled SMTP
        // socket to Bridge) silently stalled every other queued/scheduled
        // item indefinitely: checkDue() only reschedules its next tick
        // (scheduleNext()) after the whole pass settles, and this loop
        // wouldn't even reach later dueIds until the current send resolved.
        smtpStarted = true;
        const result = await withTimeout(
          this.smtpService.sendEmail(claimed.payload),
          this.sendTimeoutMs,
          `Timed out after ${this.sendTimeoutMs}ms sending queued item ${id}`,
        );
        delivered = true;
        sent += 1;
        this.emitEvent({ type: "send.sent", refId: id, subject: claimed.payload.subject, key: `send.sent:${id}` });
        // Persist "sent" with bounded retries. If every attempt fails the record stays
        // "sending" (never "failed", never resendable): startup recovery then reports
        // it as an unknown outcome to verify in the Sent folder, and the source draft
        // below is still marked sent.
        const PERSIST_SENT_ATTEMPTS = 3;
        let persistSentError: unknown;
        for (let attempt = 1; attempt <= PERSIST_SENT_ATTEMPTS; attempt += 1) {
          try {
            await this.withLock(async () => {
              const store = await this.loadUnlocked();
              const record = ownRecord(store.items, id);
              if (record && record.status === "sending") {
                record.status = "sent";
                record.sentAt = new Date().toISOString();
                record.sentMessageId = result.messageId;
                await this.save(store);
              }
            });
            persistSentError = undefined;
            break;
          } catch (error) {
            persistSentError = error;
          }
        }
        if (persistSentError) {
          this.log.error(
            'Delivery succeeded but recording the queue item as "sent" failed after retries — leaving it in "sending" (not "failed") and NOT reverting the draft, so nothing can be sent twice. Verify in the Sent folder; the message went out.',
            "DeliveryQueueService",
            { id, messageId: result.messageId, error: persistSentError },
          );
        }

        // The draft was already claimed above, before SMTP — mark it sent
        // now that delivery has actually completed, so both this path and
        // send_draft share one source of truth for "has this draft already
        // been sent". This is deliberately its own try/catch, not part of
        // the one above: SMTP already succeeded and the queue record above
        // already got written "sent", so a markSent() failure here (e.g. a
        // draft-store disk write error, unrelated to whether the email was
        // delivered) must never fall into the catch below — that catch's
        // revertSending() would put the draft back to "draft" and let a
        // later send_draft duplicate an email that already went out, and
        // its failure accounting would double-count this same item as both
        // sent and failed. Retry a bounded number of times first, since
        // nothing about the delivery itself is in doubt here — only the
        // draft-store write is failing. If every attempt still fails, the
        // draft is deliberately left stuck in "sending" rather than
        // reverted: "sending" already blocks a fresh claimForSending() (see
        // its status check), so no duplicate can go out, at the cost of the
        // draft needing manual reconciliation — this queue record's "sent"
        // status is the source of truth for what actually happened.
        if (claimedDraft) {
          const MARK_SENT_ATTEMPTS = 3;
          let markSentError: unknown;
          for (let attempt = 1; attempt <= MARK_SENT_ATTEMPTS; attempt += 1) {
            try {
              await draftStore!.markSent(claimedDraft.id, {
                messageId: result.messageId,
                accepted: result.accepted,
                rejected: result.rejected,
                response: result.response,
              });
              markSentError = undefined;
              break;
            } catch (error) {
              markSentError = error;
            }
          }
          if (markSentError) {
            this.log.error(
              'Delivery succeeded and the queue record is marked "sent", but finalizing the source draft (markSent) failed after retries — leaving the draft in "sending" rather than reverting it, since reverting would make it resendable and risk a duplicate delivery. Needs manual reconciliation: flip the draft to "sent" using this queue record as the source of truth.',
              "DeliveryQueueService",
              { id, draftId: claimedDraft.id, error: markSentError },
            );
          }
        }
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        // A timeout (withTimeout cannot cancel sendMail, which may still complete) or a connection lost after the data
        // was handed over: the server may have accepted the message. Same classifier as send_draft.
        const unknownOutcome = smtpStarted && sendOutcomeIsUnknown(error);
        // SMTP failed after the draft claim succeeded above — revert it so the draft isn't stuck in
        // "sending" forever, exactly like send_draft's own catch handler does for the same failure.
        // NOT when the outcome is unknown: reverting would make the draft sendable again and a later send_draft could
        // deliver it twice. It stays locked in "sending" (listed as active, can be deleted) until the
        // user has checked the Sent folder.
        if (claimedDraft && !delivered && !unknownOutcome) {
          await draftStore!.revertSending(claimedDraft.id);
        }
        const message = unknownOutcome
          ? `${rawMessage} — delivery outcome is unknown, the message may have been sent, or may still be sent in the background. Check the mailbox's Sent folder to confirm before resending.${claimedDraft ? " The source draft is left locked in \"sending\" so it cannot be sent twice; delete it, or recreate it, once you have checked." : ""}`
          : rawMessage;
        this.log.warn("Delivery queue item failed to send", "DeliveryQueueService", { id, error });
        await this.withLock(async () => {
          const store = await this.loadUnlocked();
          const record = ownRecord(store.items, id);
          if (record && record.status === "sending") {
            record.status = "failed";
            record.failureReason = message;
            if (unknownOutcome) record.outcomeUnknown = true;
            await this.save(store);
            this.emitEvent({ type: "send.failed", refId: id, subject: record.payload.subject, detail: message, key: `send.failed:${id}` });
          }
        });
        failed += 1;
      }
    }

    // Prune once per tick, after processing — not on every read-only list()
    // call — and only write if something actually changed.
    await this.withLock(async () => {
      const store = await this.loadUnlocked();
      if (this.pruneOldRecords(store)) await this.save(store);
    });

    return { sent, failed };
  }

  // Removes terminal (sent/failed) records past TERMINAL_RECORD_RETENTION_MS
  // so this JSON file doesn't grow without bound over the account's lifetime.
  // Mutates store.items in place; returns whether anything was pruned.
  private pruneOldRecords(store: DeliveryQueueFile): boolean {
    const cutoff = Date.now() - TERMINAL_RECORD_RETENTION_MS;
    let changed = false;
    for (const [id, record] of Object.entries(store.items)) {
      if (record.status !== "sent" && record.status !== "failed" && record.status !== "canceled") continue;
      // Age counts from when the record ended, not from when it was queued (which may be long before it was due).
      // A record that failed before closedAt was kept is dated from when it was due.
      const timestamp = record.sentAt ?? record.closedAt ?? (record.status === "failed" ? record.sendAt : record.createdAt);
      if (new Date(timestamp).getTime() < cutoff) {
        delete store.items[id];
        changed = true;
      }
    }
    return changed;
  }

  // Runs once at start(), before the catch-up checkDue() pass. A "sending"
  // record does NOT necessarily mean the previous process died mid-send —
  // this dataDir can be, and regularly is, shared by more than one live
  // server process (see withLock's comment), and that other process may
  // still be in the middle of a perfectly healthy send right now. Blindly
  // "recovering" every "sending" record found here would let a second
  // instance's startup stomp on a first instance's live, in-flight send.
  // Instead, only reclaim a record whose owning process is demonstrably gone
  // — see isAbandonedClaim below — mirroring file-lock.ts's PID-liveness
  // check for stale locks. Only then is the outcome truly unknown, so it is
  // never auto-resent; it's marked "failed" with a reason that says so
  // explicitly, for the caller to verify by hand.
  private async recoverInterruptedSends(): Promise<void> {
    await this.withLock(async () => {
      const store = await this.loadUnlocked();
      const now = Date.now();
      let changed = false;
      for (const record of Object.values(store.items)) {
        if (record.status !== "sending") continue;
        if (!this.isAbandonedClaim(record.ownerPid, record.claimedAt ?? record.createdAt, now)) continue;
        record.status = "failed";
        record.failureReason = "Interrupted by a server restart while sending — delivery outcome is unknown. Not auto-resent; check the mailbox's Sent folder to confirm whether it actually went out before resending manually.";
        changed = true;
        this.emitEvent({ type: "send.failed", refId: record.id, subject: record.payload.subject, detail: record.failureReason, key: `send.failed:${record.id}` });
      }
      if (changed) await this.save(store);
    });
  }

  // Decides whether a "sending" claim belongs to a process that's actually
  // gone, rather than just "in a transient status" — the two used to be
  // treated as the same thing, which is the bug this exists to fix. Reuses
  // file-lock.ts's exact PID-liveness mechanism (process.kill(pid, 0)) rather
  // than reimplementing it.
  //
  // - ownerPid missing entirely (a record written before this field
  //   existed): there's no PID to check, so fall back to this module's
  //   original unconditional-recovery behavior rather than leave a genuinely
  //   crashed pre-fix record stuck in "sending" forever.
  // - ownerPid confirmed dead (ESRCH): abandoned, reclaim now regardless of
  //   age.
  // - ownerPid alive, or the liveness probe was inconclusive: a live owner
  //   is actively working this record, so leave it alone — UNLESS the claim
  //   is older than RECOVERY_STALE_MS, which is treated as abandoned anyway
  //   to guard against PID reuse (the original owner exited and the OS later
  //   handed that same PID to an unrelated process). A live owner's send
  //   should resolve well within that window.
  private isAbandonedClaim(ownerPid: number | undefined, referenceTimestamp: string, now: number): boolean {
    if (ownerPid === undefined) {
      return true;
    }
    if (isProcessAlive(ownerPid) === false || isFromEarlierRun(ownerPid, Date.parse(referenceTimestamp))) {
      return true;
    }
    const ageMs = now - new Date(referenceTimestamp).getTime();
    return ageMs > RECOVERY_STALE_MS;
  }

  // In-process chain (cheap, no I/O) still serializes calls within this
  // process; withFileLock additionally serializes against every OTHER
  // process sharing this dataDir — see file-lock.ts for why that's a real,
  // everyday scenario here, not just a testing artifact.
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const locked = () => withFileLock(this.queuePath, fn);
    const run = this._lock.then(locked, locked);
    this._lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async load(): Promise<DeliveryQueueFile> {
    return this.withLock(() => this.loadUnlocked());
  }

  // Always reads from disk (no in-memory cache) so a second process sharing
  // this dataDir — e.g. a `proton-mail-bridge-client cancel-send` CLI
  // invocation running alongside a long-lived MCP server — is never invisible
  // to this instance and never gets its write silently clobbered by a stale
  // in-memory copy on the next save().
  private async loadUnlocked(): Promise<DeliveryQueueFile> {
    // Refuse to read/write this dataDir's queue if it belongs to a different
    // account than the one currently configured (see account-identity.ts) —
    // every read-modify-write path in this service goes through loadUnlocked,
    // so this is the single choke point that covers all of them. Checked once
    // per process lifetime; a mismatch throws and is never cached as "ok".
    if (!this.identityChecked) {
      await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);
      this.identityChecked = true;
    }

    await this.cleanOrphanedTempFiles();

    try {
      const raw = await readRegularFile(this.queuePath);
      const parsed = JSON.parse(raw) as DeliveryQueueFile;
      return { ...createEmptyStore(), ...parsed };
    } catch (error) {
      if (isFileNotFound(error)) {
        return createEmptyStore();
      }
      setAsideCorruptStore(this.queuePath, error, this.log, "DeliveryQueueService");
      return createEmptyStore();
    }
  }

  private async cleanOrphanedTempFiles(): Promise<void> {
    const dir = dirname(this.queuePath);
    try {
      const entries = await readdir(dir);
      const tmpFiles = entries.filter((name) => name.startsWith("delivery-queue.json") && name.endsWith(".tmp"));
      await Promise.all(
        tmpFiles.map((name) =>
          unlink(join(dir, name)).catch((err) => {
            this.log.warn(`Failed to remove orphaned temp file: ${name}`, "DeliveryQueueService", err);
          }),
        ),
      );
    } catch {
      // Directory may not exist yet — ignore.
    }
  }

  // Cross-process serialization for this read-modify-write is handled by
  // withLock() above (via withFileLock) — see its comment for why that
  // matters here (a CLI `cancel-send` racing this server's own checkDue()).
  private async save(store: DeliveryQueueFile): Promise<void> {
    for (const record of Object.values(store.items)) {
      if (record.status === "failed") record.closedAt ??= new Date().toISOString();
    }
    await mkdir(dirname(this.queuePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.queuePath, JSON.stringify(store, null, 2));
  }
}
