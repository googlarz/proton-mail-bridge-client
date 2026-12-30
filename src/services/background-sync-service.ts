import type { BackgroundSyncStatus, EmailSummary, MailboxSyncCheckpoint, ProtonMailConfig } from "../types/index.js";
import { logger, type Logger } from "../utils/logger.js";
import { LocalIndexService } from "./local-index-service.js";
import { AccountIdentityMismatchError } from "../utils/account-identity.js";
import { isLikelyAuthenticationError, SimpleIMAPService } from "./simple-imap-service.js";
import { SyncLeader } from "./sync-leader.js";

const AUTH_BACKOFF_MIN_MS = 5 * 60_000;
const AUTH_BACKOFF_MAX_MS = 30 * 60_000;
const TRANSIENT_BACKOFF_MIN_MS = 15_000;
const TRANSIENT_BACKOFF_MAX_MS = 2 * 60_000;
// A handler that always fails must not hold the automation checkpoint, and every later message, for good.
const MAX_FAILED_HANDOFFS = 3;
// Minimum wall-clock time a change-free IDLE watch iteration must occupy. Acts
// as a hard floor so the idle loop can never busy-spin, independent of how the
// underlying IMAP client behaves.
const IDLE_ITERATION_FLOOR_MS = 1_000;
// How often an instance that does not hold the sync lease checks whether it can take over the IDLE watch.
const IDLE_FOLLOWER_RECHECK_MS = 30_000;

// "auth" backs off for minutes and, for the IDLE loop, stops retrying: use it for anything that only the
// user can fix. A data directory that belongs to another account is exactly that; retrying it every
// few seconds as if it were a network blip only floods the log.
function classifyFailure(error: unknown): "auth" | "transient" {
  return isLikelyAuthenticationError(error) || error instanceof AccountIdentityMismatchError ? "auth" : "transient";
}

export class BackgroundSyncService {
  private readonly status: BackgroundSyncStatus;
  private readonly leader: SyncLeader;
  private timer?: NodeJS.Timeout;
  private activeRun?: Promise<void>;
  private idleLoop?: Promise<void>;
  private started = false;
  private readonly newMailHandlers: Array<(emails: EmailSummary[]) => Promise<void>> = [];
  private authFailureCount = 0;
  private transientFailureCount = 0;
  // Failed runs per folder since its new mail was last taken as handled.
  private readonly failedHandoffs = new Map<string, number>();

  constructor(
    private readonly config: ProtonMailConfig,
    private readonly imapService: SimpleIMAPService,
    private readonly localIndexService: LocalIndexService,
    private readonly log: Logger = logger,
  ) {
    this.leader = new SyncLeader(this.config.dataDir, this.log);
    this.status = {
      enabled: this.config.autoSync,
      running: false,
      intervalMinutes: this.config.syncInterval,
      folder: this.config.runtime.autoSyncFolder,
      full: this.config.runtime.autoSyncFull,
      limitPerFolder: this.config.runtime.autoSyncLimitPerFolder,
      startupSync: this.config.runtime.startupSync,
      idleEnabled: this.config.runtime.idleWatchEnabled,
      idleWatching: false,
      idleMaxSeconds: this.config.runtime.idleMaxSeconds,
    };
  }

  /** Called with the messages of each completed sync (the rules, then the autoresponder). A failure in one never fails the sync or stops the next. */
  addNewMailHandler(handler: (emails: EmailSummary[]) => Promise<void>): void {
    this.newMailHandlers.push(handler);
  }

  start(): void {
    if (this.started || !this.status.enabled) {
      return;
    }

    this.started = true;
    if (this.status.startupSync) {
      void this.runNow("startup");
      return;
    }

    this.startIdleLoop();
    this.scheduleNextRun();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.status.nextRunAt = undefined;
    this.status.backoffUntil = undefined;
    this.status.idleWatching = false;
    this.leader.release();
  }

  getStatus(): BackgroundSyncStatus {
    return { ...this.status };
  }

  async runNow(reason = "manual"): Promise<BackgroundSyncStatus> {
    if (!this.status.enabled) {
      return this.getStatus();
    }

    if (this.activeRun) {
      await this.activeRun;
      return this.getStatus();
    }

    // Scheduled and IDLE-triggered runs belong to one instance per data directory; an explicit run (the tool or
    // the CLI) always goes ahead.
    if (reason !== "manual") {
      const leads = this.leader.tryAcquire();
      this.status.leader = leads;
      if (!leads) {
        if (this.started) {
          this.startIdleLoop();
          this.scheduleNextRun();
        }
        return this.getStatus();
      }
    }

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.status.nextRunAt = undefined;

    this.activeRun = (async () => {
      const startedAt = new Date().toISOString();
      let failureKind: "auth" | "transient" | undefined;
      this.status.running = true;
      this.status.lastRunAt = startedAt;
      this.log.info("Starting background mailbox sync", "BackgroundSyncService", {
        reason,
        folder: this.status.folder,
        full: this.status.full,
        limitPerFolder: this.status.limitPerFolder,
      });

      try {
        const generation = this.localIndexService.getGeneration?.();
        const startedFrom = await this.automationCheckpoints();
        const snapshot = await this.imapService.collectEmailsForIndex({
          folder: this.status.folder,
          full: this.status.full,
          limitPerFolder: this.status.limitPerFolder,
          checkpoints: startedFrom,
        });

        await this.localIndexService.recordSnapshot({
          folders: snapshot.folders,
          folderListComplete: true,
          emails: snapshot.emails,
          syncedAt: snapshot.syncedAt,
          folderStats: snapshot.folderStats,
          generation,
        });

        // An unchanged window is fetched without headers and has been handed over before. Passing it on again
        // would let a handler judge those messages without knowing whether a person sent them.
        const headerless = new Set(
          snapshot.folderStats.filter((stat) => stat.strategy === "incremental_window").map((stat) => stat.folder),
        );
        const arrived = snapshot.emails.filter((email) => !headerless.has(email.folder));
        let handled = true;
        for (const handler of this.newMailHandlers) {
          try {
            await handler(arrived);
          } catch (handlerError) {
            handled = false;
            this.log.warn("Handling new mail failed", "BackgroundSyncService", { error: handlerError });
          }
        }

        if (handled) {
          this.failedHandoffs.clear();
          await this.localIndexService.recordAutomationCheckpoints?.(snapshot.folderStats, generation);
        } else {
          await this.holdAutomation(snapshot.folderStats, arrived, startedFrom, generation);
        }

        this.status.lastSuccessAt = snapshot.syncedAt;
        this.status.lastError = undefined;
        this.status.lastFailureKind = undefined;
        this.status.lastFailureMessage = undefined;
        // A successful sync attempt (this runNow) previously left a stale
        // lastIdleError visible forever after an earlier failed IDLE watch —
        // lastSuccessAt moved forward but lastIdleError never got cleared, since
        // only the IDLE loop itself (on its own next successful iteration) cleared
        // it. A caller reading run_doctor/get_runtime_status right after a
        // successful sync would see a real success alongside a leftover error that
        // no longer reflects current health.
        this.status.lastIdleError = undefined;
        this.authFailureCount = 0;
        this.transientFailureCount = 0;
        this.status.backoffUntil = undefined;
      } catch (error) {
        failureKind = classifyFailure(error);
        this.status.lastError = error instanceof Error ? error.message : String(error);
        this.status.lastFailureKind = failureKind;
        this.status.lastFailureMessage = this.status.lastError;
        this.log.error("Background mailbox sync failed", "BackgroundSyncService", {
          reason,
          failureKind,
          error,
        });
      } finally {
        this.status.running = false;
        this.activeRun = undefined;
        if (this.started) {
          if (!failureKind) {
            this.startIdleLoop();
            this.scheduleNextRun();
          } else {
            this.scheduleFailureRetry(failureKind);
          }
        }
      }
    })();

    await this.activeRun;
    return this.getStatus();
  }

  // After a failed handler the checkpoint stays where it was, so the next run hands the mail over again (a reply or
  // forward already claimed is not sent twice). After MAX_FAILED_HANDOFFS runs a folder moves on regardless.
  private async holdAutomation(
    stats: MailboxSyncCheckpoint[],
    arrived: EmailSummary[],
    startedFrom: Record<string, MailboxSyncCheckpoint>,
    generation: string | undefined,
  ): Promise<void> {
    const seen = await this.localIndexService.getAutomationCheckpoints?.();
    const record: MailboxSyncCheckpoint[] = [];
    for (const stat of stats) {
      const mail = arrived.filter((email) => email.folder === stat.folder);
      if (mail.length === 0) continue;
      const runs = (this.failedHandoffs.get(stat.folder) ?? 0) + 1;
      if (runs >= MAX_FAILED_HANDOFFS) {
        this.failedHandoffs.delete(stat.folder);
        record.push(stat);
        this.log.warn(`Gave up handling new mail in ${stat.folder} after ${runs} failed runs`, "BackgroundSyncService", {
          folder: stat.folder,
          count: mail.length,
        });
        continue;
      }
      this.failedHandoffs.set(stat.folder, runs);
      // Without an automation checkpoint the next run would start from the index, which has already moved past this
      // mail, so where this run started is written down. A full sync may have been walking old history, which is not
      // to be replayed: it goes back to the index position, not to the oldest message of the batch.
      if (seen && !seen[stat.folder]) {
        const start = startedFrom[stat.folder];
        const beforeBatch = mail.reduce((lowest, email) => Math.min(lowest, email.uid), Number.MAX_SAFE_INTEGER) - 1;
        record.push({
          ...stat,
          uidValidity: start?.uidValidity ?? stat.uidValidity,
          uidNext: undefined,
          total: undefined,
          highestUid: this.status.full ? (start?.highestUid ?? beforeBatch) : beforeBatch,
          incrementalResumeUid: this.status.full ? start?.incrementalResumeUid : undefined,
        });
      }
    }
    if (record.length > 0) await this.localIndexService.recordAutomationCheckpoints?.(record, generation);
  }

  // The index checkpoints, with the position moved back to where automation last got to: a search or a manual
  // sync advances the index alone, and the mail it indexed still has to be fetched with its headers here.
  private async automationCheckpoints(): Promise<Record<string, MailboxSyncCheckpoint>> {
    const indexed = await this.localIndexService.getSyncCheckpointMap();
    const seen = await this.localIndexService.getAutomationCheckpoints?.();
    if (!seen) return indexed;
    const result = { ...indexed };
    for (const [folder, checkpoint] of Object.entries(indexed)) {
      if (checkpoint.highestUid === undefined) continue;
      const mine = seen[folder];
      if (mine) {
        result[folder] = {
          ...checkpoint,
          uidValidity: mine.uidValidity,
          highestUid: mine.highestUid,
          incrementalResumeUid: mine.incrementalResumeUid,
          // A full sync reads a changed count as a reason to walk history again, which is the index's business.
          ...(this.status.full ? {} : { uidNext: mine.uidNext, total: mine.total }),
        };
      } else if (!this.status.full) {
        // Nothing handed over yet (first run, or an index from an older version): a total that cannot match
        // makes the overlap window be fetched with headers once.
        result[folder] = { ...checkpoint, total: -1 };
      }
    }
    return result;
  }

  private scheduleNextRun(): void {
    if (!this.started || !this.status.enabled) {
      return;
    }

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const delayMs = Math.max(1, this.status.intervalMinutes) * 60_000;
    this.scheduleTimer(delayMs, "interval");
  }

  private scheduleFailureRetry(kind: "auth" | "transient"): void {
    const count = kind === "auth" ? ++this.authFailureCount : ++this.transientFailureCount;
    if (kind === "auth") {
      this.transientFailureCount = 0;
    } else {
      this.authFailureCount = 0;
    }

    const minDelay = kind === "auth" ? AUTH_BACKOFF_MIN_MS : TRANSIENT_BACKOFF_MIN_MS;
    const maxDelay = kind === "auth" ? AUTH_BACKOFF_MAX_MS : TRANSIENT_BACKOFF_MAX_MS;
    const delayMs = Math.min(maxDelay, minDelay * 2 ** Math.max(0, count - 1));
    this.status.backoffUntil = new Date(Date.now() + delayMs).toISOString();
    this.scheduleTimer(delayMs, `${kind}-retry`);
  }

  private scheduleTimer(delayMs: number, reason: string): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    const nextRunAt = new Date(Date.now() + delayMs).toISOString();
    this.status.nextRunAt = nextRunAt;
    this.timer = setTimeout(() => {
      void this.runNow(reason);
    }, delayMs);
    this.timer.unref?.();
  }

  // autoSyncFolder is a comma-separated list ("INBOX,Sent") for the periodic index
  // sync, but IMAP IDLE can only watch a single mailbox per connection — always
  // watch the first entry (INBOX by default) for live updates.
  private get primaryIdleFolder(): string | undefined {
    return this.status.folder?.split(",")[0]?.trim() || undefined;
  }

  private startIdleLoop(): void {
    if (this.idleLoop || !this.status.idleEnabled || !this.primaryIdleFolder) {
      return;
    }

    this.idleLoop = (async () => {
      let failCount = 0;
      while (this.started && this.status.enabled && this.status.idleEnabled && this.primaryIdleFolder) {
        if (!this.leader.tryAcquire()) {
          this.status.leader = false;
          this.status.idleWatching = false;
          await this.waitForRetry(IDLE_FOLLOWER_RECHECK_MS);
          continue;
        }
        this.status.leader = true;
        this.status.idleWatching = true;
        const iterationStartedAt = Date.now();
        try {
          const result = await this.imapService.waitForMailboxChanges({
            folder: this.primaryIdleFolder,
            timeoutMs: this.status.idleMaxSeconds * 1000,
          });
          failCount = 0;
          this.status.lastIdleAt = result.checkedAt;
          this.status.lastIdleError = undefined;
          if (result.changed) {
            this.status.lastIdleChangeAt = result.checkedAt;
            this.status.lastIdleEventCount = result.events.length;
            await this.runNow("idle");
          } else {
            // Backstop against a busy spin: a change-free watch cycle should have
            // spent roughly idleMaxSeconds blocking in IDLE. If it returned far
            // sooner (a no-op idle(), a fast-failing reconnect, or any future
            // library regression), enforce a floor so this loop can never peg a
            // CPU core the way an orphaned process once did.
            await this.enforceIdleFloor(iterationStartedAt);
          }
        } catch (error) {
          this.status.lastIdleError = error instanceof Error ? error.message : String(error);
          const failureKind = classifyFailure(error);
          this.log.warn("Mailbox IDLE watch failed", "BackgroundSyncService", {
            folder: this.primaryIdleFolder,
            failureKind,
            error,
          });
          if (failureKind === "auth") {
            this.status.lastFailureKind = "auth";
            this.status.lastError = this.status.lastIdleError;
            this.scheduleFailureRetry("auth");
            break;
          }
          const delayMs = Math.min(1000 * Math.pow(2, failCount), 300_000);
          failCount += 1;
          await this.waitForRetry(delayMs);
        }
      }
      this.status.idleWatching = false;
      this.idleLoop = undefined;
    })();
  }

  private async enforceIdleFloor(iterationStartedAt: number): Promise<void> {
    const elapsed = Date.now() - iterationStartedAt;
    const remaining = IDLE_ITERATION_FLOOR_MS - elapsed;
    if (remaining > 0) {
      await this.waitForRetry(remaining);
    }
  }

  private async waitForRetry(delayMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
  }
}
