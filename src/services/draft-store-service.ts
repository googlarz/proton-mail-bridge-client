import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, readdir, unlink } from "node:fs/promises";
import { readRegularFile } from "../utils/regular-file.js";
import { dirname, join } from "node:path";
import type {
  DraftMode,
  DraftRecord,
  RemoteDraftRef,
  DraftSendResult,
  ProtonMailConfig,
} from "../types/index.js";
import { ensureAccountIdentityMatches } from "../utils/account-identity.js";
import { mergeAttachmentFiles } from "../utils/attachment-files.js";
import { withFileLock } from "../utils/file-lock.js";
import { extractDomain } from "../utils/helpers.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { isFileNotFound, setAsideCorruptStore } from "../utils/corrupt-store.js";
import { logger, type Logger } from "../utils/logger.js";
import { ownRecord } from "../utils/own-record.js";
import { placeDriveLinks, type DriveLink } from "../utils/drive-links.js";

interface DraftStoreFile {
  version: number;
  updatedAt?: string;
  drafts: Record<string, DraftRecord>;
}

// A "sent" draft is a completed historical record, same as a terminal
// delivery-queue/snooze entry — it has no more state transitions ahead of it,
// so keeping it forever only grows drafts.json (every draft operation does a
// full JSON.parse/JSON.stringify of the whole file, so that growth is a real
// cost, not just disk). Active "draft" records are never pruned, regardless
// of age — only ones already marked sent, and only once they're old enough
// that nobody is realistically still looking them up.
const SENT_DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function createEmptyStore(): DraftStoreFile {
  return {
    version: 1,
    updatedAt: undefined,
    drafts: {},
  };
}

// Hash of every draft field that ends up in the remote MIME (see syncDraftToRemote).
export function draftSyncFingerprint(draft: DraftRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        draft.to, draft.cc, draft.bcc, draft.subject, draft.body, draft.isHtml, draft.priority,
        draft.replyTo, draft.from, draft.inReplyTo, draft.references, draft.draftMessageId, draft.attachments,
      ]),
    )
    .digest("hex");
}

export interface BodyEdit {
  find: string;
  replace: string;
  // Replace every occurrence instead of requiring exactly one.
  all?: boolean;
}

// Applies find/replace edits, in order, to a draft body. All-or-nothing: any edit that
// cannot be applied unambiguously throws, and the caller keeps the original body.
// Editing by fragment instead of resending the whole body is what makes iterating on a
// long draft cheap — the model only has to write the words that change.
export function applyBodyEdits(body: string, edits: BodyEdit[]): { body: string; replacements: number } {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("bodyEdits must be a non-empty array of {find, replace} objects.");
  }
  let current = body;
  let replacements = 0;
  edits.forEach((edit, index) => {
    const label = `bodyEdits[${index}]`;
    if (typeof edit?.find !== "string" || edit.find.length === 0) {
      throw new Error(`${label}.find must be a non-empty string.`);
    }
    if (typeof edit.replace !== "string") {
      throw new Error(`${label}.replace must be a string (use "" to delete the text).`);
    }
    const occurrences = current.split(edit.find).length - 1;
    if (occurrences === 0) {
      throw new Error(`${label}: the text to replace was not found in the draft body (edits apply in order, so an earlier edit may have changed it).`);
    }
    if (occurrences > 1 && edit.all !== true) {
      throw new Error(`${label}: the text to replace appears ${occurrences} times — include more surrounding text to make it unique, or set all:true to replace every occurrence.`);
    }
    current = current.split(edit.find).join(edit.replace);
    replacements += occurrences;
  });
  return { body: current, replacements };
}

export class DraftStoreService {
  private readonly draftPath: string;
  private _lock: Promise<void> = Promise.resolve();
  private identityChecked = false;

  constructor(
    private readonly config: ProtonMailConfig,
    private readonly log: Logger = logger,
  ) {
    this.draftPath = join(this.config.dataDir, "drafts.json");
  }

  async listDrafts(includeSent = false): Promise<DraftRecord[]> {
    const store = await this.load();
    return Object.values(store.drafts)
      // A draft stuck in "sending" (e.g. the process crashed between
      // claimForSending() and markSent()) is not a completed record like
      // "sent" — it still needs a human to notice and resolve it, so it's
      // treated as active here rather than being hidden from the default
      // (non-includeSent) listing.
      .filter((draft) => includeSent || draft.status !== "sent")
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async getDraft(id: string): Promise<DraftRecord> {
    const store = await this.load();
    const draft = ownRecord(store.drafts, id);
    if (!draft) {
      throw new Error(`Draft not found for id ${id}`);
    }
    return draft;
  }

  async createDraft(input: {
    mode?: DraftMode;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    body: string;
    isHtml?: boolean;
    priority?: "high" | "normal" | "low";
    replyTo?: string;
    from?: string;
    inReplyTo?: string;
    references?: string[];
    attachments?: DraftRecord["attachments"];
    sourceEmailId?: string;
    sourceMessageId?: string;
    notes?: string;
  }): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const now = new Date().toISOString();
      const draft: DraftRecord = {
        id: randomUUID(),
        status: "draft",
        mode: input.mode ?? "compose",
        createdAt: now,
        updatedAt: now,
        to: [...(input.to ?? [])],
        cc: [...(input.cc ?? [])],
        bcc: [...(input.bcc ?? [])],
        subject: input.subject,
        body: input.body,
        isHtml: Boolean(input.isHtml),
        priority: input.priority,
        replyTo: input.replyTo,
        from: input.from,
        inReplyTo: input.inReplyTo,
        references: input.references ? [...input.references] : undefined,
        draftMessageId: this.createDraftMessageId(),
        attachments: [...(input.attachments ?? [])],
        sourceEmailId: input.sourceEmailId,
        sourceMessageId: input.sourceMessageId,
        notes: input.notes,
        remoteSyncState: "local_only",
      };

      store.updatedAt = now;
      store.drafts[draft.id] = draft;
      await this.save(store);
      return draft;
    });
  }

  async updateDraft(
    id: string,
    patch: {
      to?: string[];
      cc?: string[];
      bcc?: string[];
      subject?: string;
      body?: string;
      // Find/replace edits applied to the STORED body under the store lock, so concurrent
      // edits of different fragments both land. Mutually exclusive with `body`.
      bodyEdits?: BodyEdit[];
      isHtml?: boolean;
      priority?: "high" | "normal" | "low";
      replyTo?: string;
      from?: string;
      inReplyTo?: string;
      references?: string[];
      attachmentAdditions?: DraftRecord["attachments"];
      attachments?: DraftRecord["attachments"];
      notes?: string;
      // Written into the body after the edits above, replacing an earlier block (see placeDriveLinks).
      driveLinks?: DriveLink[];
    },
  ): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (!existing) {
        throw new Error(`Draft not found for id ${id}`);
      }

      // The SMTP transaction is running on the version claimForSending() snapshotted;
      // a newer version saved now would be recorded as "sent" by markSent although it
      // was never delivered.
      if (existing.status === "sending") {
        throw new Error(
          `Draft ${id} is being sent right now — wait for the send to finish (or fail) before editing it.`,
        );
      }
      // An edit now would leave status "sent" on text that was never delivered (and update_draft would
      // upload it to the Drafts folder). Create a new draft to send something else.
      if (existing.status === "sent") {
        throw new Error(`Draft ${id} has already been sent and can no longer be edited — create a new draft instead.`);
      }

      const updatedAt = new Date().toISOString();
      const edited = patch.bodyEdits ? applyBodyEdits(existing.body, patch.bodyEdits).body : patch.body ?? existing.body;
      const isHtml = typeof patch.isHtml === "boolean" ? patch.isHtml : existing.isHtml;
      const nextDraft: DraftRecord = {
        ...existing,
        updatedAt,
        to: patch.to ? [...patch.to] : existing.to,
        cc: patch.cc ? [...patch.cc] : existing.cc,
        bcc: patch.bcc ? [...patch.bcc] : existing.bcc,
        subject: patch.subject ?? existing.subject,
        body: placeDriveLinks(edited, patch.driveLinks ?? [], { isHtml, mode: existing.mode }),
        isHtml,
        priority: patch.priority ?? existing.priority,
        replyTo: patch.replyTo ?? existing.replyTo,
        from: patch.from ?? existing.from,
        inReplyTo: patch.inReplyTo ?? existing.inReplyTo,
        references: patch.references ? [...patch.references] : existing.references,
        // Merge against the locked version so two file additions cannot overwrite each other.
        attachments: patch.attachmentAdditions
          ? mergeAttachmentFiles(this.config, existing.attachments, patch.attachmentAdditions)
          : patch.attachments ? [...patch.attachments] : existing.attachments,
        notes: patch.notes ?? existing.notes,
        // A local edit makes the remote copy stale: drop "synced" in the same write so
        // a later identical update_draft can't be mistaken for "already in sync".
        // remoteDraft is kept, so the next sync still updates the existing remote copy.
        remoteSyncState: existing.remoteSyncState === "synced" ? "local_only" : existing.remoteSyncState,
      };

      store.updatedAt = updatedAt;
      store.drafts[id] = nextDraft;
      await this.save(store);
      return nextDraft;
    });
  }

  async markSent(id: string, result: DraftSendResult): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (!existing) {
        throw new Error(`Draft not found for id ${id}`);
      }

      const sentAt = new Date().toISOString();
      const nextDraft: DraftRecord = {
        ...existing,
        status: "sent",
        sentAt,
        updatedAt: sentAt,
        lastSendResult: result,
      };

      store.updatedAt = sentAt;
      store.drafts[id] = nextDraft;
      await this.save(store);
      return nextDraft;
    });
  }

  // Atomically claims a draft for sending: only succeeds when the draft is
  // still "draft", flipping it to "sending" under the same lock that reads
  // it. Found live: two concurrent send_draft calls for the same draft id
  // both read status "draft", both passed the old plain-getDraft check, and
  // both called SMTP — a genuine duplicate send. Routing the read+write
  // through withLock closes that window: whichever call wins the claim sees
  // "draft" and flips it, and every other caller — a second concurrent
  // send_draft, an already-completed send, or a scheduled send that already
  // fired via DeliveryQueueService.checkDue() — sees a non-"draft" status
  // and is rejected before ever reaching SMTP.
  // beforeClaim runs under the store lock, after the draft was found sendable; it throws to refuse the claim.
  async claimForSending(id: string, expectedDraft?: DraftRecord, beforeClaim?: () => Promise<void>): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = this.sendableDraft(store, id, expectedDraft);
      await beforeClaim?.();
      return this.saveSending(store, existing);
    });
  }

  // For a scheduled send of an earlier snapshot: claims the draft only while it still is that message. A draft edited
  // since is left alone (undefined), so that sending the snapshot never marks unsent text as sent.
  async claimForScheduledSend(id: string, isSnapshot: (draft: DraftRecord) => boolean): Promise<DraftRecord | undefined> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = this.sendableDraft(store, id);
      return isSnapshot(existing) ? this.saveSending(store, existing) : undefined;
    });
  }

  // Runs fn while the draft is unclaimed and unchanged, so no send or edit can slip between the check and what fn
  // writes (a scheduled send). fn must not call back into this store: the lock is not reentrant.
  async whileSendable<T>(id: string, expectedDraft: DraftRecord, fn: () => Promise<T>): Promise<T> {
    return this.withLock(async () => {
      this.sendableDraft(await this.loadUnlocked(), id, expectedDraft);
      return fn();
    });
  }

  private sendableDraft(store: DraftStoreFile, id: string, expectedDraft?: DraftRecord): DraftRecord {
    const existing = ownRecord(store.drafts, id);
    if (!existing) {
      throw new Error(`Draft not found for id ${id}`);
    }
    if (existing.status !== "draft") {
      throw new Error(`Draft ${id} is not sendable (status: ${existing.status})`);
    }
    if (expectedDraft && !isDeepStrictEqual(existing, expectedDraft)) {
      throw new Error(`Draft ${id} changed before sending. Review it again.`);
    }
    return existing;
  }

  private async saveSending(store: DraftStoreFile, existing: DraftRecord): Promise<DraftRecord> {
    const updatedAt = new Date().toISOString();
    const nextDraft: DraftRecord = {
      ...existing,
      status: "sending",
      updatedAt,
    };

    store.updatedAt = updatedAt;
    store.drafts[existing.id] = nextDraft;
    await this.save(store);
    return nextDraft;
  }

  // Reverts a failed send's claim back to "draft" so the draft can be
  // retried, mirroring SnoozeService.wake()'s catch handler reverting
  // "waking" back to "pending" on a failed moveEmail. Only writes if the
  // record is still "sending" — if something else already moved it on
  // (e.g. a concurrent finalize), this must not clobber that outcome.
  async revertSending(id: string): Promise<void> {
    await this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (existing?.status !== "sending") {
        return;
      }

      const updatedAt = new Date().toISOString();
      store.drafts[id] = { ...existing, status: "draft", updatedAt };
      store.updatedAt = updatedAt;
      await this.save(store);
    });
  }

  // syncedFingerprint = draftSyncFingerprint() of the draft version whose MIME was
  // actually uploaded. If the stored draft has changed since (a newer local edit landed
  // while the upload was in flight), the remote copy is stale, so the draft must not be
  // marked synced — but the remote ref is still recorded so the next sync updates it.
  async markRemoteSynced(id: string, remoteDraft: RemoteDraftRef, syncedFingerprint?: string): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (!existing) {
        throw new Error(`Draft not found for id ${id}`);
      }
      const stillCurrent = syncedFingerprint === undefined || draftSyncFingerprint(existing) === syncedFingerprint;

      const updatedAt = new Date().toISOString();
      const nextDraft: DraftRecord = {
        ...existing,
        updatedAt,
        remoteSyncState: stillCurrent ? "synced" : "local_only",
        remoteSyncError: undefined,
        remoteDraft,
      };

      store.updatedAt = updatedAt;
      store.drafts[id] = nextDraft;
      await this.save(store);
      return nextDraft;
    });
  }

  async markRemoteSyncError(id: string, message: string): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (!existing) {
        throw new Error(`Draft not found for id ${id}`);
      }

      const updatedAt = new Date().toISOString();
      const nextDraft: DraftRecord = {
        ...existing,
        updatedAt,
        remoteSyncState: "sync_failed",
        remoteSyncError: message,
      };

      store.updatedAt = updatedAt;
      store.drafts[id] = nextDraft;
      await this.save(store);
      return nextDraft;
    });
  }

  async clearRemoteSync(id: string): Promise<DraftRecord> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (!existing) {
        throw new Error(`Draft not found for id ${id}`);
      }

      const updatedAt = new Date().toISOString();
      const nextDraft: DraftRecord = {
        ...existing,
        updatedAt,
        remoteSyncState: "local_only",
        remoteSyncError: undefined,
        remoteDraft: undefined,
      };

      store.updatedAt = updatedAt;
      store.drafts[id] = nextDraft;
      await this.save(store);
      return nextDraft;
    });
  }

  // With expectedDraft, only that revision is removed: an edit saved since the caller read it survives.
  async deleteDraft(id: string, expectedDraft?: DraftRecord): Promise<{ id: string; removed: boolean }> {
    return this.withLock(async () => {
      const store = await this.loadUnlocked();
      const existing = ownRecord(store.drafts, id);
      if (!existing) {
        return { id, removed: false };
      }
      // draftMessageId is left out: a record stored without one gets a new value on every load.
      if (expectedDraft && !isDeepStrictEqual({ ...existing, draftMessageId: "" }, { ...expectedDraft, draftMessageId: "" })) {
        throw new Error(`Draft ${id} changed before it could be deleted. Nothing was removed; review it again.`);
      }

      delete store.drafts[id];
      store.updatedAt = new Date().toISOString();
      await this.save(store);
      return { id, removed: true };
    });
  }

  async clear(): Promise<{ path: string; removed: boolean }> {
    return this.withLock(async () => {
      // clear() deletes the store file directly rather than going through
      // loadUnlocked(), so it must run the same account-identity guard
      // loadUnlocked() runs — otherwise a mismatched account could delete
      // another account's entire draft store with no prior read having
      // checked identity. Reuses the same identityChecked flag so a
      // process that already checked (via a prior load/save) doesn't pay
      // the cost twice, but a fresh instance where clear() is the very
      // first call still gets checked here.
      if (!this.identityChecked) {
        await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);
        this.identityChecked = true;
      }

      try {
        await rm(this.draftPath);
        return { path: this.draftPath, removed: true };
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error as { code?: string }).code === "ENOENT"
        ) {
          return { path: this.draftPath, removed: false };
        }
        this.log.warn("Failed to clear draft store", "DraftStoreService", error);
        throw error;
      }
    });
  }

  // In-process chain (cheap, no I/O) still serializes calls within this
  // process; withFileLock additionally serializes against every OTHER
  // process sharing this dataDir — see file-lock.ts for why that's a real,
  // everyday scenario here, not just a testing artifact. This closes GAP-16
  // (below), which used to warn that concurrent server instances weren't
  // supported at all.
  // Serializes remote (IMAP) syncs of ONE draft, in this process and across processes
  // sharing the dataDir. Deliberately a separate lock from withLock: an upload can take
  // seconds and must not block every other draft operation while it runs. Without it,
  // two concurrent first syncs both saw "no remote draft yet" and both APPENDed, leaving
  // an orphan copy in the remote Drafts folder.
  private readonly syncChains = new Map<string, Promise<unknown>>();

  async withDraftSyncLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const locked = () => withFileLock(`${this.draftPath}.sync-${id}`, fn);
    const previous = this.syncChains.get(id) ?? Promise.resolve();
    const run = previous.then(locked, locked);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.syncChains.set(id, tail);
    void tail.then(() => {
      if (this.syncChains.get(id) === tail) this.syncChains.delete(id);
    });
    return run;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const locked = () => withFileLock(this.draftPath, fn);
    const run = this._lock.then(locked, locked);
    this._lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async load(): Promise<DraftStoreFile> {
    return this.withLock(() => this.loadUnlocked());
  }

  // Always reads from disk (no in-memory cache) — same reasoning as
  // DeliveryQueueService.loadUnlocked: a second process sharing this
  // dataDir must never be invisible to this instance, and its write must
  // never be silently clobbered by a stale in-memory copy on the next save().
  private async loadUnlocked(): Promise<DraftStoreFile> {
    // See DeliveryQueueService.loadUnlocked's identical guard: refuse to
    // read/write this dataDir's store if it belongs to a different account.
    if (!this.identityChecked) {
      await ensureAccountIdentityMatches(this.config.dataDir, this.config.smtp.username);
      this.identityChecked = true;
    }

    // GAP-09: Clean up orphaned .tmp files left by a previous crashed write.
    await this.cleanOrphanedTempFiles();

    try {
      const raw = await readRegularFile(this.draftPath);
      const parsed = JSON.parse(raw) as DraftStoreFile;
      const drafts = Object.fromEntries(
        Object.entries(parsed.drafts ?? {}).map(([id, draft]) => [id, this.normalizeDraft(draft)]),
      );
      return {
        ...createEmptyStore(),
        ...parsed,
        drafts,
      };
    } catch (error) {
      if (isFileNotFound(error)) {
        return createEmptyStore();
      }

      // GAP-09: only a JSON parse failure means the file is corrupt; it is backed up for manual
      // recovery. Any other read error is rethrown so the next save() cannot overwrite real drafts.
      setAsideCorruptStore(this.draftPath, error, this.log, "DraftStoreService");
      return createEmptyStore();
    }
  }

  private async cleanOrphanedTempFiles(): Promise<void> {
    const dir = dirname(this.draftPath);
    try {
      const entries = await readdir(dir);
      // Every sibling store (delivery-queue/snooze/template) scopes this to
      // its own filename — this one didn't, so it deleted *any* .tmp file in
      // the shared dataDir. cleanOrphanedTempFiles runs on nearly every draft
      // operation (loadUnlocked), so a draft read/write racing another
      // store's in-flight atomic save (e.g. TemplateService's
      // templates.json.tmp mid-write-before-rename) could delete that other
      // store's temp file out from under it, making its rename() throw ENOENT
      // and silently lose whatever it was saving.
      const tmpFiles = entries.filter((name) => name.startsWith("drafts.json") && name.endsWith(".tmp"));
      await Promise.all(
        tmpFiles.map((name) =>
          unlink(join(dir, name)).catch((err) => {
            this.log.warn(`Failed to remove orphaned temp file: ${name}`, "DraftStoreService", err);
          }),
        ),
      );
    } catch {
      // Directory may not exist yet — ignore.
    }
  }

  private async save(store: DraftStoreFile): Promise<void> {
    this.pruneSentDrafts(store);
    await mkdir(dirname(this.draftPath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.draftPath, JSON.stringify(store, null, 2));
  }

  // Pruning here (a write-path helper called opportunistically from save())
  // rather than in load()/loadUnlocked() means read-only listDrafts() calls
  // never rewrite the file — only an operation that was already going to
  // write pays the pruning cost.
  private pruneSentDrafts(store: DraftStoreFile): void {
    const cutoff = Date.now() - SENT_DRAFT_RETENTION_MS;
    for (const [id, draft] of Object.entries(store.drafts)) {
      if (draft.status !== "sent") {
        continue;
      }
      // Falls back to createdAt when sentAt is missing, mirroring
      // delivery-queue-service.ts/snooze-service.ts's own pruning — every
      // current "sent" draft always has sentAt (set in the same object
      // literal as the status change), so this path isn't reachable today,
      // but a future migration/import producing a "sent" draft without it
      // would otherwise never be pruned, silently reintroducing the
      // unbounded growth this method exists to prevent.
      const referenceTime = draft.sentAt ?? draft.createdAt;
      const referenceMs = Date.parse(referenceTime);
      if (!Number.isNaN(referenceMs) && referenceMs < cutoff) {
        delete store.drafts[id];
      }
    }
  }

  private normalizeDraft(draft: DraftRecord): DraftRecord {
    return {
      ...draft,
      draftMessageId: draft.draftMessageId || this.createDraftMessageId(),
      remoteSyncState: draft.remoteSyncState || "local_only",
      attachments: [...(draft.attachments ?? [])],
      cc: [...(draft.cc ?? [])],
      bcc: [...(draft.bcc ?? [])],
      to: [...(draft.to ?? [])],
    };
  }

  private createDraftMessageId(): string {
    const domain = extractDomain(this.config.smtp.username) || "localhost";
    return `<draft-${randomUUID()}@${domain}>`;
  }
}
