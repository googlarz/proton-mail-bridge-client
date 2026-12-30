import { randomUUID } from "node:crypto";
import { mkdir, open, stat, unlink } from "node:fs/promises";
import { readRegularFile } from "./regular-file.js";
import { dirname } from "node:path";
import { logger } from "./logger.js";

// Cross-process advisory lock for the JSON-backed stores (SnoozeService,
// DeliveryQueueService, DraftStoreService, TemplateService). Each of those
// already serializes access *within* one process via an in-process promise
// chain, but that provides zero protection against a second process sharing
// the same dataDir — and that's a real, everyday scenario here, not a
// contrived one: Claude Desktop can and does spawn more than one MCP server
// instance against the same account (confirmed live: two server processes,
// both children of one Claude.app, running concurrently). Without this, two
// processes racing a load-modify-save cycle silently lose one side's write —
// confirmed live via a snooze wake racing a manual cancel on the same id.
//
// Uses atomic exclusive-create (open with "wx", which fails with EEXIST if
// the file already exists) rather than a library — no new dependency for
// what's a well-understood, ~30-line primitive.

const LOCK_RETRY_MS = 50;
const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
// A lock file older than this is assumed to belong to a process that died
// while holding it (crash, kill -9) rather than one still working — stolen
// instead of blocking forever. Generous relative to how briefly these
// load-modify-save cycles actually take.
const STALE_LOCK_MS = 30_000;
const EMPTY_LOCK_STALE_MS = 2_000;

// Taking over a stale lock is itself a critical section. Two waiters can both judge the same lock stale; if
// each then removes "the" lock and creates its own, the second removes the first's brand-new lock and both
// end up inside the protected section. So stealing is serialized behind a short-lived guard file, and the
// staleness verdict is taken again while holding it: a waiter that arrives second sees the first stealer's
// fresh lock (live PID) and backs off.
const STEAL_GUARD_STALE_MS = 5_000;

// Windows refuses to open a file another process has just deleted (delete pending) with EPERM/EACCES/EBUSY
// instead of letting the exclusive create succeed; that is contention, not a real failure.
function isWindowsContention(code: string | undefined): boolean {
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
}

async function stealStale(lockPath: string, maxHeldMs: number): Promise<void> {
  const guard = `${lockPath}.steal`;
  let handle;
  try {
    handle = await open(guard, "wx");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (isWindowsContention(code)) return; // the guard is being removed right now; look again
    if (code !== "EEXIST") throw error;
    // Someone else is stealing right now. A guard left behind by a process that died mid-steal is removed
    // once it is old; either way this waiter just loops and looks again.
    const info = await stat(guard).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > STEAL_GUARD_STALE_MS) await unlink(guard).catch(() => undefined);
    return;
  }
  try {
    await handle.close();
    if (await isStale(lockPath, maxHeldMs)) {
      logger.warn(`Stale lock file detected, stealing it: ${lockPath}`, "FileLock");
      await unlink(lockPath).catch(() => undefined);
    }
  } finally {
    await unlink(guard).catch(() => undefined);
  }
}

function lockPathFor(storePath: string): string {
  return `${storePath}.lock`;
}

// Liveness probe for the PID encoded in a lock file's token (see acquire()).
// process.kill(pid, 0) sends no signal — it just asks the OS whether it
// could — so this never touches the other process, it only inspects the
// error: ESRCH means no such process (dead), EPERM means it exists but we
// lack permission to signal it (still alive), anything else is inconclusive.
//
// Exported so DeliveryQueueService/SnoozeService's startup recovery can reuse
// this exact mechanism to decide whether a record's *owning process* (not
// just a lock file) is still alive — see the "ownerPid" handling in their
// recoverInterruptedSends()/recoverInterruptedWakes(). Same rationale as the
// stale-lock fix below: a transient status alone can't tell "owner crashed"
// apart from "owner still working", only a liveness check on the recorded
// PID can.
export function isProcessAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    return undefined;
  }
}

const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

// Our own PID on something written before this process started: an earlier run had the same PID (in a container
// the server is PID 1 every time), so the liveness probe would find "it" alive for ever.
export function isFromEarlierRun(pid: number, writtenAtMs: number): boolean {
  return pid === process.pid && writtenAtMs < PROCESS_STARTED_AT;
}

async function isStale(lockPath: string, maxHeldMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    const ageMs = Date.now() - info.mtimeMs;

    // Confirmed live: a lock file's own content encodes its holder's PID
    // (the "${pid}-${uuid}" token written in acquire()) — so before falling
    // back to pure age, ask the OS directly whether that PID still exists.
    // This closes a found-live gap: an ungraceful holder death (kill -9,
    // OOM kill, crash) leaves the lock file behind, and every other process
    // sharing the store would otherwise crash-loop against
    // LOCK_ACQUIRE_TIMEOUT_MS for up to STALE_LOCK_MS (30s) after every such
    // death, since age alone can't tell "dead holder" apart from "slow but
    // live holder". A dead PID means the lock is stealable immediately,
    // regardless of age.
    const content = await readRegularFile(lockPath).catch(() => undefined);
    const pidMatch = content?.match(/^(\d+)-/);
    if (pidMatch) {
      const pid = Number(pidMatch[1]);
      if (isFromEarlierRun(pid, info.mtimeMs)) return true;
      const alive = isProcessAlive(pid);
      if (alive === false) {
        return true;
      }
      if (alive === true) {
        // Confirmed alive — never steal on STALE_LOCK_MS; only a caller
        // that bounds its own work passes a finite maxHeldMs. Falling through to the age check here (a real, found-live
        // bug) let a second process steal a live holder's lock after just
        // 30s of legitimately slow I/O (long-running critical section, or
        // the process resuming from sleep), silently reintroducing the
        // lost-update race this lock exists to prevent — the token check in
        // release() only stops the *original* holder from unlinking a lock
        // it no longer owns, it doesn't restore mutual exclusion once two
        // processes are both inside the critical section at once.
        return ageMs > maxHeldMs;
      }
      // Probe was inconclusive (unexpected error code) — be conservative
      // and fall through to the existing age-based check below rather than
      // assume anything about a PID we can't rule out.
    }
    // An empty lock is a holder that crashed between creating the file and writing its token (writing takes
    // milliseconds), so it does not need the long wait that unknown content gets.
    if (content === "" && ageMs > EMPTY_LOCK_STALE_MS) {
      return true;
    }
    // Malformed/legacy lock content (no parseable PID prefix) also falls
    // through here rather than throwing.

    return ageMs > STALE_LOCK_MS;
  } catch {
    // Already gone — not stale, just no longer contended.
    return false;
  }
}

// Returns a token unique to this acquisition — release() must present it
// back before unlinking, so a slow holder whose lock got stolen as stale
// can never delete the *new* owner's active lock out from under it (found
// on review: the previous version unlinked unconditionally, so a stolen
// lock's original holder finishing late would delete whoever stole it,
// letting a third caller acquire while the second still believed it held
// exclusivity — reintroducing the exact lost-update race this exists to
// prevent).
async function acquire(lockPath: string, maxHeldMs: number): Promise<string> {
  // A lock is often the first thing written, so it may be what creates the data directory: owner-only.
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  const token = `${process.pid}-${randomUUID()}`;

  for (;;) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(token);
        await handle.close();
      } catch (error) {
        // The file now exists but does not carry our token. Left behind it would be an empty lock that
        // nobody owns and everybody waits on.
        await handle.close().catch(() => undefined);
        await unlink(lockPath).catch(() => undefined);
        throw error;
      }
      return token;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
      const contendedOnWindows = isWindowsContention(code);
      if (code !== "EEXIST" && !contendedOnWindows) {
        throw error;
      }

      if (!contendedOnWindows && (await isStale(lockPath, maxHeldMs))) {
        await stealStale(lockPath, maxHeldMs);
        continue;
      }

      if (Date.now() > deadline) {
        const owner = await readRegularFile(lockPath).catch(() => "unknown");
        const pid = owner.match(/^(\d+)-/)?.[1];
        throw new Error(
          `Timed out after ${LOCK_ACQUIRE_TIMEOUT_MS / 1000}s waiting for ${pid ? `server process ${pid}` : "another process"} ` +
            `to release ${lockPath}. Nothing was started. Try again shortly, or stop that process if it is stuck.`,
        );
      }

      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}

async function release(lockPath: string, token: string): Promise<void> {
  const current = await readRegularFile(lockPath).catch(() => undefined);
  if (current !== undefined && current !== token) {
    // Stolen as stale by another process while we were still working —
    // that lock is now theirs. Deleting it here would let a third caller
    // acquire while they still believe they hold it.
    return;
  }
  await unlink(lockPath).catch(() => undefined);
}

// Serializes `fn` against every other process (not just this one) also
// calling withFileLock on the same storePath. Always releases the lock even
// if `fn` throws. A lock older than `maxHeldMs` is taken over even from a live holder.
export async function withFileLock<T>(storePath: string, fn: () => Promise<T>, maxHeldMs = Infinity): Promise<T> {
  const lockPath = lockPathFor(storePath);
  const token = await acquire(lockPath, maxHeldMs);
  try {
    return await fn();
  } finally {
    await release(lockPath, token);
  }
}
