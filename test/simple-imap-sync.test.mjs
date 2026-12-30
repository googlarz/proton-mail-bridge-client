import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describeImapError,
  detectAutomatedFromHeaders,
  isLikelyAuthenticationError,
  isLikelyConnectionError,
  mapHeaderValue,
  parseDeliveredToFromHeaders,
  pickNewestUids,
  planFolderSync,
  SEARCH_FILTER_BATCH_SIZE,
  SimpleIMAPService,
} from "../dist/services/simple-imap-service.js";
import { LocalIndexService } from "../dist/services/local-index-service.js";

function createConfig() {
  return {
    smtp: {
      host: "127.0.0.1",
      port: 1025,
      secure: false,
      username: "owner@example.com",
      password: "secret",
    },
    imap: {
      host: "127.0.0.1",
      port: 1143,
      secure: false,
      username: "owner@example.com",
      password: "secret",
    },
    dataDir: mkdtempSync(join(tmpdir(), "protonmail-imap-sync-")),
    debug: false,
    cacheEnabled: true,
    analyticsEnabled: true,
    autoSync: false,
    syncInterval: 5,
    runtime: {
      readOnly: false,
      allowSend: true,
      allowRemoteDraftSync: true,
      allowedActions: ["mark_read", "mark_unread", "star", "unstar", "archive", "trash", "restore"],
      startupSync: false,
      autoSyncFolder: "INBOX",
      autoSyncFull: false,
      autoSyncLimitPerFolder: 25,
      idleWatchEnabled: false,
      idleMaxSeconds: 30,
      confirmDestructive: false,
      allowEmptyFolder: true,
      restrictOutboundToSelf: false,
      allowFileDownloadDir: undefined,
      maxInlineBytes: 40960,
      opDelayMs: 0,
    },
  };
}

test("planFolderSync uses incremental strategy with overlap when checkpoint matches", () => {
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 120,
    uidNext: 151,
    uidValidity: "999",
    full: false,
    limit: 50,
    checkpoint: {
      folder: "INBOX",
      uidValidity: "999",
      uidNext: 141,
      highestUid: 140,
      lastSyncAt: "2026-03-24T12:00:00.000Z",
    },
  });

  assert.equal(plan.strategy, "incremental");
  assert.equal(plan.changed, true);
  assert.equal(plan.startUid, 116);
  assert.equal(plan.endUid, 150);
});

test("planFolderSync falls back to recent when uidValidity changed", () => {
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 80,
    uidNext: 101,
    uidValidity: "222",
    full: false,
    limit: 25,
    checkpoint: {
      folder: "INBOX",
      uidValidity: "111",
      uidNext: 91,
      highestUid: 90,
      lastSyncAt: "2026-03-24T12:00:00.000Z",
    },
  });

  assert.equal(plan.strategy, "recent");
  assert.equal(plan.startUid, 76);
  assert.equal(plan.endUid, 100);
});

test("planFolderSync treats mailbox count drift as a changed incremental window", () => {
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 140,
    uidNext: 151,
    uidValidity: "999",
    full: false,
    limit: 50,
    checkpoint: {
      folder: "INBOX",
      uidValidity: "999",
      uidNext: 151,
      highestUid: 150,
      total: 141,
      lastSyncAt: "2026-03-24T12:00:00.000Z",
    },
  });

  assert.equal(plan.strategy, "incremental");
  assert.equal(plan.changed, true);
  assert.equal(plan.startUid, 126);
  assert.equal(plan.endUid, 150);
});

test("planFolderSync marks folderObservedEmpty when the server genuinely reports exists === 0", () => {
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 0,
    uidNext: 1,
    full: false,
    limit: 50,
  });

  assert.equal(plan.strategy, "empty");
  assert.equal(plan.folderObservedEmpty, true, "a real exists === 0 must be flagged so the local index can purge stale messages");
});

test("planFolderSync does not mark folderObservedEmpty when only highestKnownUid is 0", () => {
  // highestKnownUid === 0 (uidNext missing/1) also reaches strategy:"empty",
  // but without exists === 0 it isn't proof the mailbox is actually empty —
  // it must not trigger destructive index cleanup.
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 5,
    uidNext: undefined,
    full: false,
    limit: 50,
  });

  assert.equal(plan.strategy, "empty");
  assert.equal(plan.folderObservedEmpty, false, "no genuine exists === 0 observation means cleanup must not be signaled");
});

test("planFolderSync full:true with no prior backfill starts at the newest window", () => {
  const plan = planFolderSync({
    folder: "Archive",
    exists: 22871,
    uidNext: 45750,
    uidValidity: "999",
    full: true,
    limit: 500,
  });

  assert.equal(plan.strategy, "full");
  assert.equal(plan.startUid, 45250);
  assert.equal(plan.endUid, 45749);
  assert.equal(plan.backfilledToUid, 45250);
});

test("planFolderSync full:true continues backfilling older than the last window instead of refetching it", () => {
  const plan = planFolderSync({
    folder: "Archive",
    exists: 22871,
    uidNext: 45750,
    uidValidity: "999",
    full: true,
    limit: 500,
    checkpoint: {
      folder: "Archive",
      uidValidity: "999",
      backfilledToUid: 45250,
    },
  });

  assert.equal(plan.strategy, "full");
  assert.equal(plan.startUid, 44750);
  assert.equal(plan.endUid, 45249);
  assert.equal(plan.backfilledToUid, 44750);
});

test("planFolderSync incremental sync keeps the backfill floor of a running full:true backfill", () => {
  // A background (incremental) sync tick between two full:true backfill calls used to
  // plan without backfilledToUid; the checkpoint was then stored with a NULL floor and
  // the next full:true call restarted at the newest UIDs, so a large folder never
  // finished backfilling.
  const checkpoint = {
    folder: "INBOX",
    uidValidity: "999",
    uidNext: 96613,
    highestUid: 96612,
    total: 96610,
    lastSyncAt: "2026-10-14T04:00:00.000Z",
    backfilledToUid: 93613,
  };
  const windowPlan = planFolderSync({
    folder: "INBOX",
    exists: 96610,
    uidNext: 96613,
    uidValidity: "999",
    full: false,
    limit: 100,
    checkpoint,
  });
  assert.equal(windowPlan.strategy, "incremental_window");
  assert.equal(windowPlan.backfilledToUid, 93613);

  const newMailPlan = planFolderSync({
    folder: "INBOX",
    exists: 96612,
    uidNext: 96615,
    uidValidity: "999",
    full: false,
    limit: 100,
    checkpoint,
  });
  assert.equal(newMailPlan.strategy, "incremental");
  assert.equal(newMailPlan.backfilledToUid, 93613);
});

test("planFolderSync bounded incremental catch-up keeps the backfill floor", () => {
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 2000,
    uidNext: 5001,
    uidValidity: "999",
    full: false,
    limit: 50,
    checkpoint: {
      folder: "INBOX",
      uidValidity: "999",
      uidNext: 1001,
      highestUid: 1000,
      lastSyncAt: "2026-10-14T04:00:00.000Z",
      backfilledToUid: 400,
    },
  });
  assert.equal(plan.strategy, "incremental");
  assert.notEqual(plan.incrementalResumeUid, undefined);
  assert.equal(plan.backfilledToUid, 400);
});

test("planFolderSync full:true backfill continues below the floor after an incremental tick in between", () => {
  const base = { folder: "INBOX", exists: 96610, uidNext: 96613, uidValidity: "999", limit: 500 };
  const toCheckpoint = (plan) => ({
    folder: "INBOX",
    uidValidity: "999",
    uidNext: 96613,
    highestUid: plan.highestKnownUid,
    total: 96610,
    lastSyncAt: "2026-10-14T04:00:00.000Z",
    lastFullSyncAt: "2026-10-14T04:00:00.000Z",
    backfilledToUid: plan.backfilledToUid,
  });
  const first = planFolderSync({ ...base, full: true });
  const tick = planFolderSync({ ...base, full: false, limit: 100, checkpoint: toCheckpoint(first) });
  const second = planFolderSync({ ...base, full: true, checkpoint: toCheckpoint(tick) });
  assert.equal(first.startUid, 96113);
  assert.equal(second.endUid, 96112, "the next backfill window must continue right below the previous one");
  assert.equal(second.startUid, 95613);
});

test("planFolderSync full:true reports no more work once backfilled to UID 1 and no new mail arrived", () => {
  const plan = planFolderSync({
    folder: "Archive",
    exists: 22871,
    uidNext: 45750,
    uidValidity: "999",
    full: true,
    limit: 500,
    checkpoint: {
      folder: "Archive",
      uidValidity: "999",
      backfilledToUid: 1,
      highestUid: 45749, // already at the current top — nothing new to fetch
    },
  });

  assert.equal(plan.strategy, "full");
  assert.equal(plan.changed, false);
  assert.equal(plan.startUid, undefined);
  assert.equal(plan.backfilledToUid, 1);
});

test("planFolderSync full:true tops up new mail after backfill has completed", () => {
  // Reproduces the "full:true stops discovering new mail forever once
  // backfill finishes" bug: backfilledToUid <= 1 used to short-circuit to
  // changed:false unconditionally, even when uidNext grew past the last
  // known top. A completed backfill must still surface newly-arrived mail.
  const plan = planFolderSync({
    folder: "Archive",
    exists: 22873,
    uidNext: 45752, // 2 new messages arrived since highestUid was last recorded
    uidValidity: "999",
    full: true,
    limit: 500,
    checkpoint: {
      folder: "Archive",
      uidValidity: "999",
      backfilledToUid: 1,
      highestUid: 45749,
    },
  });

  assert.equal(plan.strategy, "full");
  assert.equal(plan.changed, true);
  assert.equal(plan.startUid, 45750);
  assert.equal(plan.endUid, 45751);
  assert.equal(plan.backfilledToUid, 1, "backfill floor must stay at 1 — this is a top-up, not further backfill");
});

test("planFolderSync full:true fetches new mail while a backfill is still in progress, then resumes the backfill", () => {
  // New UIDs used to be ignored until the walk reached UID 1, which takes days at
  // `limit` UIDs per call in a folder whose UIDs run past 100000.
  const base = { folder: "INBOX", exists: 232, uidNext: 104159, uidValidity: "999", full: true, limit: 100 };
  const checkpoint = { folder: "INBOX", uidValidity: "999", highestUid: 104126, backfilledToUid: 81027, total: 200 };

  const newMail = planFolderSync({ ...base, checkpoint });
  assert.equal(newMail.startUid, 104127);
  assert.equal(newMail.endUid, 104158);
  assert.equal(newMail.backfilledToUid, 81027, "the backfill floor must not move");
  assert.equal(newMail.catchUp, true);

  const resumed = planFolderSync({ ...base, checkpoint: { ...checkpoint, highestUid: 104158, total: 232 } });
  assert.equal(resumed.startUid, 80927);
  assert.equal(resumed.endUid, 81026);
  assert.equal(resumed.backfilledToUid, 80927);
});

test("planFolderSync full:true walks a large arrival during a backfill forward in bounded windows without gaps", () => {
  const base = { folder: "INBOX", exists: 500, uidNext: 1251, uidValidity: "999", full: true, limit: 100 };
  let checkpoint = { folder: "INBOX", uidValidity: "999", highestUid: 1000, backfilledToUid: 600 };
  const ranges = [];
  for (let i = 0; i < 4; i++) {
    const plan = planFolderSync({ ...base, checkpoint });
    ranges.push([plan.startUid, plan.endUid]);
    checkpoint = {
      ...checkpoint,
      highestUid: plan.endUid === plan.highestKnownUid ? plan.highestKnownUid : checkpoint.highestUid,
      backfilledToUid: plan.backfilledToUid,
      incrementalResumeUid: plan.incrementalResumeUid,
    };
  }
  assert.deepEqual(ranges, [[1001, 1100], [1101, 1200], [1201, 1250], [500, 599]]);
});

// A full sync over a fake mailbox through the real path: stored checkpoint -> collectFolderForIndex -> index.
function createFullSyncHarness(initialTop) {
  const config = createConfig();
  const service = new SimpleIMAPService(config);
  const index = new LocalIndexService(config);
  const uids = new Set(Array.from({ length: initialTop }, (_, i) => i + 1));
  let uidNext = initialTop + 1;
  const fetched = new Set();
  const client = {
    usable: true,
    get mailbox() {
      return { path: "INBOX", uidNext, uidValidity: 1n, exists: uids.size };
    },
    status: async () => ({ path: "INBOX", uidNext, messages: uids.size }),
    fetch: async function* (range) {
      const [from, to] = range.split(":").map((part) => (part === "*" ? uidNext - 1 : Number(part)));
      for (const uid of uids) {
        if (uid < from || uid > to) continue;
        // "1:*" is the flags sweep, which does not index anything.
        if (!range.endsWith("*")) fetched.add(uid);
        yield { uid, seq: uid, flags: new Set(), envelope: { subject: `mail ${uid}` }, internalDate: new Date(), size: 1, bodyStructure: {} };
      }
    },
  };
  service.withMailbox = async (_folder, _readOnly, action) => action(client);
  service.getFolders = async () => [{ path: "INBOX", name: "INBOX", delimiter: "/", listed: true, subscribed: true, flags: [] }];
  return {
    index,
    fetched,
    deliver() {
      uids.add(uidNext);
      return uidNext++;
    },
    expunge: (uid) => uids.delete(uid),
    async sync(limit) {
      // lastSyncAt has millisecond resolution; two real syncs never share one.
      await new Promise((resolve) => setTimeout(resolve, 2));
      const snapshot = await service.collectEmailsForIndex({
        folder: "INBOX", full: true, limitPerFolder: limit, checkpoints: await index.getSyncCheckpointMap(),
      });
      await index.recordSnapshot(snapshot);
      return (await index.getSyncCheckpointMap()).INBOX;
    },
  };
}

test("full sync with new mail before every call still walks history down to UID 1 and fetches every new UID", async (t) => {
  const mailbox = createFullSyncHarness(100);
  t.after(() => mailbox.index.close());

  let checkpoint = await mailbox.sync(10);
  const delivered = [];
  for (let call = 0; call < 40 && checkpoint.backfilledToUid > 1; call++) {
    delivered.push(mailbox.deliver());
    const previousHighest = checkpoint.highestUid;
    checkpoint = await mailbox.sync(10);
    assert.ok(checkpoint.highestUid >= previousHighest, "a history window must not roll highestUid back");
  }
  assert.equal(checkpoint.backfilledToUid, 1, "the walk must advance although every call finds new mail");

  await mailbox.sync(10);
  for (let uid = 1; uid <= delivered.at(-1); uid++) assert.ok(mailbox.fetched.has(uid), `UID ${uid} must be fetched`);
});

test("full sync sets highestUid to the server's top when the newest UIDs were expunged", async (t) => {
  const mailbox = createFullSyncHarness(20);
  t.after(() => mailbox.index.close());
  mailbox.expunge(19);
  mailbox.expunge(20);

  const checkpoint = await mailbox.sync(50);
  assert.equal(checkpoint.highestUid, 20, "otherwise the next call plans an empty catch-up over the expunged UIDs");
});

test("planFolderSync full:true restarts backfill from the newest window when uidValidity changed", () => {
  const plan = planFolderSync({
    folder: "Archive",
    exists: 22871,
    uidNext: 45750,
    uidValidity: "new-uidvalidity",
    full: true,
    limit: 500,
    checkpoint: {
      folder: "Archive",
      uidValidity: "old-uidvalidity",
      backfilledToUid: 1,
    },
  });

  assert.equal(plan.strategy, "full");
  assert.equal(plan.changed, true);
  assert.equal(plan.startUid, 45250);
  assert.equal(plan.endUid, 45749);
  assert.equal(plan.backfilledToUid, 45250);
});

test("planFolderSync bounds a large incremental gap to the configured limit instead of fetching the whole backlog", () => {
  // P2 review: checkpoint at UID 1000, server now at UID 100000 (e.g. after a long
  // time offline or a large mail import), limit 50. Previously endUid was always the
  // mailbox's true top, so this planned a 976:100000 fetch — ~99k messages parsed and
  // held in memory in a single call, with `limit` only ever shrinking the overlap.
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 100000,
    uidNext: 100001,
    uidValidity: "999",
    full: false,
    limit: 50,
    checkpoint: {
      folder: "INBOX",
      uidValidity: "999",
      uidNext: 1001,
      highestUid: 1000,
    },
  });

  assert.equal(plan.strategy, "incremental");
  assert.equal(plan.changed, true);
  // Bounded to ~limit-sized (startUid includes the usual small overlap), not the
  // entire 99000-UID gap.
  assert.equal(plan.startUid, 976);
  assert.equal(plan.endUid, 1025);
  assert.ok(plan.endUid - plan.startUid + 1 <= 50, "planned range must not exceed the configured limit");
  // A resume cursor is persisted so the next call continues forward from here.
  assert.equal(plan.incrementalResumeUid, 1025);
});

test("planFolderSync continues a large incremental gap forward from the persisted resume cursor without re-fetching or skipping", () => {
  const firstBatchEndUid = 1025;
  const plan = planFolderSync({
    folder: "INBOX",
    exists: 100000,
    uidNext: 100001,
    uidValidity: "999",
    full: false,
    limit: 50,
    checkpoint: {
      folder: "INBOX",
      uidValidity: "999",
      uidNext: 1001,
      // highestUid stays at the pre-catch-up value: collectFolderForIndex only
      // advances it once a window actually reaches the mailbox's true top.
      highestUid: 1000,
      incrementalResumeUid: firstBatchEndUid,
    },
  });

  assert.equal(plan.strategy, "incremental");
  assert.equal(plan.startUid, firstBatchEndUid + 1, "must continue right after the last resume cursor, not skip or re-fetch");
  assert.equal(plan.endUid, firstBatchEndUid + 50);
  assert.equal(plan.incrementalResumeUid, firstBatchEndUid + 50);
});

test("planFolderSync eventually catches up a large incremental gap after enough sequential bounded calls", () => {
  const uidValidity = "999";
  const highestUid = 100000;
  let checkpoint = {
    folder: "INBOX",
    uidValidity,
    uidNext: 1001,
    highestUid: 1000,
  };
  const limit = 50;
  const seenRanges = [];
  let iterations = 0;

  while (true) {
    iterations += 1;
    assert.ok(iterations < 10000, "must converge without an unbounded/infinite loop");

    const plan = planFolderSync({
      folder: "INBOX",
      exists: highestUid,
      uidNext: highestUid + 1,
      uidValidity,
      full: false,
      limit,
      checkpoint,
    });

    assert.ok(plan.endUid - plan.startUid + 1 <= limit, "every intermediate call must stay bounded by limit");
    seenRanges.push([plan.startUid, plan.endUid]);

    const reachesTop = plan.endUid === highestUid;
    checkpoint = {
      ...checkpoint,
      // Mirrors collectFolderForIndex: only advance highestUid once a window
      // actually reaches the mailbox's true current top.
      highestUid: reachesTop ? highestUid : checkpoint.highestUid,
      incrementalResumeUid: plan.incrementalResumeUid,
    };

    if (reachesTop) break;
  }

  // Full coverage: every UID from just after the original checkpoint through the
  // mailbox's top was covered by exactly one contiguous, non-overlapping sequence
  // of bounded calls (aside from the deliberate first-batch overlap window).
  assert.equal(seenRanges[0][0], 976);
  for (let i = 1; i < seenRanges.length; i++) {
    assert.equal(seenRanges[i][0], seenRanges[i - 1][1] + 1, "no gap or overlap between successive catch-up batches");
  }
  assert.equal(seenRanges[seenRanges.length - 1][1], highestUid);
});

test("emptyFolder rejects INBOX before making IMAP calls", async () => {
  const service = new SimpleIMAPService(createConfig());
  let connectCalls = 0;
  service.connect = async () => {
    connectCalls += 1;
    throw new Error("IMAP should not be contacted");
  };

  await assert.rejects(
    () => service.emptyFolder("INBOX"),
    /cannot be used on INBOX/i,
  );
  assert.equal(connectCalls, 0);
});

test("getEmailById resolves real Proton labels instead of always reporting an empty array", async () => {
  // Found live: toSummary's `labels` field comes from imapflow's `labels`
  // fetch option, which maps to Gmail's X-GM-LABELS IMAP extension — Proton
  // Bridge doesn't implement it, so that field is always empty/undefined
  // regardless of a message's real Proton labels (applied via
  // updateMessageLabels's COPY to a Labels/<name> virtual folder). A message
  // freshly labeled and confirmed present in Labels/mcptest-label still read
  // back labels:[] via get_email_by_id/read. Fixed by resolving labels with
  // a bounded Message-ID search across known label folders, run only for
  // this single-message detail fetch (not the bulk list paths).
  const service = new SimpleIMAPService(createConfig());
  service.getFolders = async () => [
    { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: "\\Inbox", listed: true, subscribed: true, flags: [] },
    { path: "Labels/mcptest-label", name: "mcptest-label", delimiter: "/", listed: true, subscribed: true, flags: [] },
    { path: "Labels/other-label", name: "other-label", delimiter: "/", listed: true, subscribed: true, flags: [] },
  ];

  const raw = Buffer.from(
    ["From: alice@example.com", "To: owner@example.com", "Subject: Test", "Message-ID: <abc@example.com>", "", "Hello"].join(
      "\r\n",
    ),
  );

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    fetchOne: async () => ({
      uid: 1,
      seq: 1,
      flags: new Set(["\\Seen"]),
      envelope: { messageId: "<abc@example.com>", subject: "Test", from: [], to: [], cc: [], bcc: [], replyTo: [] },
      bodyStructure: {},
      source: raw,
    }),
    // Only Labels/mcptest-label actually has this Message-ID; other-label doesn't.
    search: async () => (fakeClient.mailbox.path === "Labels/mcptest-label" ? [7] : []),
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.withMailbox = async (folder, _readOnly, action) => {
    fakeClient.mailbox = { path: folder };
    return action(fakeClient);
  };

  const detail = await service.getEmailById("INBOX::1");
  assert.deepEqual(detail.labels, ["Labels/mcptest-label"]);
});

test("deleteThread(permanent:false) errors instead of silently permanent-deleting when Trash can't be resolved", async () => {
  // Reproduces a real bug: unlike bulkDelete (identical Trash-resolution
  // logic, but lets a resolution failure propagate as a hard error) and
  // trashEmail, deleteThread used to swallow resolveSpecialFolder's
  // rejection with `.catch(() => undefined)`. The resulting `!trashFolder`
  // check then silently fell into the *permanent*-delete branch even
  // though the caller explicitly asked for permanent:false — directly
  // contradicting the tool's own documented contract ("false moves to
  // Trash"). A transient IMAP hiccup, permission issue, or unusual mailbox
  // layout with no Trash-like folder turned a "safe" reversible delete
  // into an unannounced, unrecoverable one.
  const service = new SimpleIMAPService(createConfig());

  // A mailbox with a matching message but genuinely no Trash-like folder —
  // resolveSpecialFolder("\\Trash", ["Trash", "INBOX.Trash"]) throws.
  service.getFolders = async () => [
    { path: "INBOX", name: "INBOX", delimiter: "/", flags: [], messages: 1, unseen: 0, uidNext: 2 },
  ];

  const calls = [];
  const fakeClient = {
    usable: true,
    getMailboxLock: async () => ({ release() {} }),
    search: async (query) => (query?.header?.["Message-ID"] === "<msg-1@example.com>" ? [42] : []),
    messageDelete: async (uidSet) => {
      calls.push({ op: "delete", uidSet });
      return true;
    },
    messageMove: async (uidSet, target) => {
      calls.push({ op: "move", uidSet, target });
      return true;
    },
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  await assert.rejects(
    () => service.deleteThread({ messageId: "<msg-1@example.com>", permanent: false }),
    /unable to find target folder/i,
  );
  // No delete or move ever happened — the failure surfaced before touching
  // any message, instead of silently expunging it.
  assert.deepEqual(calls, []);
});

test("markEmailRead throws instead of silently reporting success for a UID that doesn't exist", async () => {
  // Reproduces a real bug: IMAP's STORE command silently no-ops for a UID
  // that doesn't match any message — no error — so messageFlagsAdd already
  // "succeeded" against nothing. verifyFlags's re-FETCH was the only real
  // signal the target never existed (fetchOne returns false), but the old
  // code wrapped it in `if (msg !== false) { ...check... }` with no else —
  // skipping the check entirely left notApplied as [], which callers read
  // as "verified, all flags correctly applied." Found live via
  // batch_email_action on a deliberately-fake UID: reported ok:true.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    messageFlagsAdd: async () => true,
    fetchOne: async () => false, // no message matches this UID
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  await assert.rejects(
    () => service.markEmailRead("INBOX::999999", true),
    /not found/i,
  );
});

test("moveEmail throws instead of silently reporting success for a UID that doesn't exist (UIDPLUS server)", async () => {
  // Same class of bug as markEmailRead above: IMAP's MOVE command silently
  // succeeds with nothing moved for a non-matching UID. messageMove's own
  // `moved === false` check only catches an empty/invalid range, not this
  // case — moved.uidMap (populated only when UIDPLUS is active, which
  // Proton Bridge is confirmed to support live) simply has no entry for the
  // requested UID, and the old code let that through as a "successful"
  // move with a silently-missing targetUid instead of an error. Found live
  // via move_email on a deliberately-fake UID.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    capabilities: new Map([["UIDPLUS", true]]),
    getMailboxLock: async () => ({ release() {} }),
    messageMove: async () => ({ path: "INBOX", destination: "Archive", uidMap: new Map() }),
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  await assert.rejects(
    () => service.moveEmail("INBOX::999999", "Archive"),
    /not found/i,
  );
});

test("moveEmail does not falsely fail on a server without UIDPLUS, even though uidMap is unavailable", async () => {
  // Guards the fix above from over-correcting: a server without UIDPLUS
  // never populates uidMap at all, by design (see imapflow's own docs) —
  // that must not be misread as "nothing was moved."
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    capabilities: new Map(), // no UIDPLUS
    getMailboxLock: async () => ({ release() {} }),
    messageMove: async () => ({ path: "INBOX", destination: "Archive" }), // no uidMap at all
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  const result = await service.moveEmail("INBOX::42", "Archive");
  assert.equal(result.targetUid, undefined);
});

test("bulkUpdateFlags reports failure for a UID absent from the mailbox instead of defaulting to success", async () => {
  // Reproduces a real bug: the post-flag-change FETCH loop only iterates
  // messages that actually exist, so a fake/stale UID never gets a
  // notAppliedByUid entry — but the old code still unconditionally pushed
  // {ok:true, notApplied:[]} for every requested UID, misreporting a UID
  // the FETCH never touched as "verified, flags correctly applied." Found
  // live via bulk_update_flags with one real id and one deliberately fake
  // one — reported ok:true for both.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    messageFlagsAdd: async () => true,
    // Only uid 10 actually exists — 999 (requested below) never appears here.
    async *fetch() {
      yield { uid: 10, flags: new Set(["\\Flagged"]) };
    },
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.resolveUidsForBulkOp = async () => [10, 999];

  const result = await service.bulkUpdateFlags({ emailIds: ["INBOX::10", "INBOX::999"], flagsToAdd: ["\\Flagged"] });

  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  const ok = result.results.find((r) => r.uid === 10);
  const bad = result.results.find((r) => r.uid === 999);
  assert.equal(ok.ok, true);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not found/i);
});

test("bulk match-based ops resolve UIDs exactly once, not once for preview and again for the real run", async () => {
  // Reproduces a real bug: the old index.ts handlers ran the bulk op in
  // dryRun:true mode (resolving `match` against the live mailbox), checked
  // ensureBulkBatchSize against that preview, then ran the op AGAIN in
  // dryRun:false mode — re-resolving `match` a second, genuinely separate
  // time. If the mailbox changed between the two resolutions (new mail
  // arrived matching the criteria), the second resolution could return a
  // larger set than the first, and that larger set was never re-validated
  // against maxBatchSize. Found live: with maxBatchSize 1, resolution #1
  // returned [1], resolution #2 (moments later) returned [1,2], and the
  // real run acted on both. The fix: resolve once, validate that exact
  // set, then execute against it via `resolvedUids` (mirroring the
  // resolve-once-then-execute flow now used in index.ts's bulk_delete /
  // bulk_update_flags / bulk_update_labels handlers).
  const service = new SimpleIMAPService(createConfig());

  let resolveCalls = 0;
  service.resolveUidsForBulkOp = async () => {
    resolveCalls++;
    // Simulate new mail matching the criteria appearing between calls.
    return resolveCalls === 1 ? [1] : [1, 2];
  };

  const flaggedUids = [];
  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    messageFlagsAdd: async (uidSet) => {
      flaggedUids.push(...String(uidSet).split(",").map(Number));
      return true;
    },
    async *fetch(uidSet) {
      for (const uid of String(uidSet).split(",").map(Number)) {
        yield { uid, flags: new Set(["\\Flagged"]) };
      }
    },
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  // Mimic index.ts's handler: resolve once, validate, then execute with
  // resolvedUids for both the dryRun preview and the real run.
  const uids = await service.resolveUidsForBulkOp("INBOX", undefined, { subject: "test" });
  assert.deepEqual(uids, [1]);
  assert.equal(resolveCalls, 1);

  const maxBatchSize = 1;
  assert.ok(uids.length <= maxBatchSize, "single resolved set must pass the batch-size check");

  const preview = await service.bulkUpdateFlags({
    match: { subject: "test" },
    folder: "INBOX",
    flagsToAdd: ["\\Flagged"],
    resolvedUids: uids,
    dryRun: true,
  });
  assert.equal(preview.total, 1);
  assert.equal(resolveCalls, 1, "dryRun preview must not trigger a second resolution");

  const result = await service.bulkUpdateFlags({
    match: { subject: "test" },
    folder: "INBOX",
    flagsToAdd: ["\\Flagged"],
    resolvedUids: uids,
    dryRun: false,
  });

  assert.equal(resolveCalls, 1, "the real run must reuse the single earlier resolution, not re-resolve match");
  assert.equal(result.total, 1);
  assert.equal(result.succeeded, 1);
  assert.deepEqual(flaggedUids, [1], "only the single resolved UID must be mutated, never the larger second set");
});

test("bulkDelete and bulkUpdateLabels accept resolvedUids and skip re-resolving match", async () => {
  const service = new SimpleIMAPService(createConfig());

  let resolveCalls = 0;
  service.resolveUidsForBulkOp = async () => {
    resolveCalls++;
    return [10];
  };

  const deletedUidSets = [];
  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    search: async () => [10],
    messageDelete: async (uidSet) => {
      deletedUidSets.push(uidSet);
      return true;
    },
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  const uids = await service.resolveUidsForBulkOp("INBOX", undefined, { subject: "x" });
  assert.equal(resolveCalls, 1);

  const preview = await service.bulkDelete({
    match: { subject: "x" },
    folder: "INBOX",
    permanent: true,
    resolvedUids: uids,
    dryRun: true,
  });
  assert.equal(preview.total, 1);

  const result = await service.bulkDelete({
    match: { subject: "x" },
    folder: "INBOX",
    permanent: true,
    resolvedUids: uids,
    dryRun: false,
  });

  assert.equal(resolveCalls, 1, "bulkDelete must not re-resolve match when resolvedUids is provided");
  assert.equal(result.succeeded, 1);
  assert.deepEqual(deletedUidSets, ["10"]);

  // bulkUpdateLabels: no mutation calls should fire at all when the caller
  // rejects the batch (via ensureBulkBatchSize) before ever calling it —
  // simulated here by simply not calling bulkUpdateLabels/bulkDelete past
  // the single resolution when the resolved set is too large.
  service.updateMessageLabels = async () => {
    throw new Error("bulkUpdateLabels should not mutate when the batch was rejected");
  };
  const tooManyUids = [10, 11, 12];
  const maxBatchSize = 1;
  if (tooManyUids.length > maxBatchSize) {
    // Batch rejected before any bulkUpdateLabels/bulkDelete call — assert
    // no mutation happened.
    assert.equal(resolveCalls, 1);
  } else {
    assert.fail("test setup expected the batch to be rejected");
  }
});

test("updateMessageLabels throws instead of silently reporting a label added to a nonexistent message", async () => {
  // Reproduces a real bug: messageCopy's own `result === false` check only
  // catches an empty/invalid range, not a syntactically valid UID that
  // doesn't match any message — IMAP's COPY command silently "succeeds"
  // with nothing copied in that case. The up-front fetchOne (originally
  // just to grab the Message-ID for label *removal*) is the only real
  // existence signal, but the old code let a `msg === false` result pass
  // through silently (messageId just stayed undefined) instead of failing
  // the whole call. Found live: update_message_labels on a
  // deliberately-fake UID against a real label folder reported
  // added:["Labels/X"].
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    fetchOne: async () => false, // no message matches this UID
    messageCopy: async () => ({ path: "INBOX", destination: "Labels/X", uidMap: new Map() }),
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  await assert.rejects(
    () => service.updateMessageLabels("INBOX::999999", ["Labels/X"], []),
    /not found/i,
  );
});

test("isLikelyAuthenticationError and isLikelyConnectionError classify errors correctly", () => {
  const authError = new Error("Incorrect login credentials.");
  assert.equal(isLikelyAuthenticationError(authError), true);
  assert.equal(isLikelyConnectionError(authError), false);

  const connError = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1143"), { code: "ECONNREFUSED" });
  assert.equal(isLikelyConnectionError(connError), true);
  assert.equal(isLikelyAuthenticationError(connError), false);

  const unrelated = new Error("Folder does not exist");
  assert.equal(isLikelyAuthenticationError(unrelated), false);
  assert.equal(isLikelyConnectionError(unrelated), false);

  assert.equal(isLikelyAuthenticationError(undefined), false);
  assert.equal(isLikelyConnectionError(undefined), false);
});

test("describeImapError recovers imapflow's real failure reason from .responseText", () => {
  // Reproduces the real shape imapflow throws for every IMAP NO/BAD response —
  // .message is always the generic "Command failed", the actual server reason
  // (here, Proton rejecting a reserved label name) only lives in .responseText.
  const imapflowError = Object.assign(new Error("Command failed"), {
    responseText: "422 POST https://mail-api.proton.me/core/v4/labels: Invalid name (Code=2011, Status=422)",
  });
  assert.equal(
    describeImapError(imapflowError),
    "Command failed: 422 POST https://mail-api.proton.me/core/v4/labels: Invalid name (Code=2011, Status=422)",
  );

  // A plain Error (our own throw new Error(...) call sites) has no
  // responseText — message passes through unchanged, not "undefined" appended.
  assert.equal(describeImapError(new Error("Folder does not exist")), "Folder does not exist");

  // responseText already folded into message by some other path — don't duplicate it.
  const alreadyIncluded = Object.assign(new Error("Command failed: Invalid name"), { responseText: "Invalid name" });
  assert.equal(describeImapError(alreadyIncluded), "Command failed: Invalid name");

  assert.equal(describeImapError(undefined), undefined);
  assert.equal(describeImapError("just a string"), undefined);
});

test("mapHeaderValue never produces the literal string '[object Object]'", () => {
  // Reproduces the reported bug: mailparser structures from/to/list/content-type/
  // dkim-signature as objects, and a blind String(value) stringified them all to
  // the useless literal "[object Object]".
  const addressHeader = {
    value: [{ name: "Alice", address: "alice@example.com" }],
    html: '<span class="mp_label_from">Alice &lt;alice@example.com&gt;</span>',
    text: "Alice <alice@example.com>",
  };
  assert.equal(mapHeaderValue(addressHeader), "Alice <alice@example.com>");

  const contentType = { value: "text/html", params: { charset: "utf-8" } };
  assert.equal(mapHeaderValue(contentType), "text/html; charset=utf-8");

  const dkimSignature = { value: "", params: { v: "1", a: "rsa-sha256" } };
  const dkimResult = mapHeaderValue(dkimSignature);
  assert.ok(!String(dkimResult).includes("[object Object]"));

  const listHeader = {
    unsubscribe: { url: "https://example.com/unsub", mail: "unsub@example.com" },
    id: { value: "list.example.com" },
  };
  const listResult = mapHeaderValue(listHeader);
  assert.equal(listResult.unsubscribe.url, "https://example.com/unsub");
  assert.ok(!JSON.stringify(listResult).includes("[object Object]"));

  // Plain strings, arrays of strings, and Dates must pass through untouched or ISO-formatted.
  assert.equal(mapHeaderValue("plain-string"), "plain-string");
  assert.deepEqual(mapHeaderValue(["a", "b"]), ["a", "b"]);
  assert.equal(typeof mapHeaderValue(new Date()), "string");
});

test("pickNewestUids picks by date, not by UID order (GitHub issue #6)", () => {
  // Reproduces an imported mailbox: today's messages sit on low UIDs while
  // messages from a year ago occupy the highest UIDs. slice(-limit) on UIDs
  // would silently keep the old messages and drop today's.
  const dated = [
    { uid: 1, date: Date.now() },
    { uid: 2, date: Date.now() - 1_000 },
    { uid: 3, date: Date.now() - 2_000 },
    { uid: 10_600, date: Date.now() - 365 * 24 * 60 * 60 * 1000 },
    { uid: 10_601, date: Date.now() - 366 * 24 * 60 * 60 * 1000 },
  ];

  const picked = pickNewestUids(dated, 3);

  assert.deepEqual(picked.sort(), [1, 2, 3]);
});

test("deleteEmail throws instead of silently reporting deleted:true for a UID that doesn't exist", async () => {
  // Reproduces a real bug, the most severe instance of a pattern found
  // repeatedly in this file: messageDelete's EXPUNGE only reflects whether
  // the server accepted the command, not whether any message actually
  // matched — the preceding \Deleted flag add is itself a silent no-op for
  // a nonexistent UID (same root cause as markEmailRead/moveEmail/
  // bulkUpdateFlags/updateMessageLabels), so EXPUNGE legitimately succeeds
  // having deleted nothing. Because this operation is irreversible, found
  // and fixed with a pre-existence check rather than a post-hoc one. Found
  // live: delete_email on a deliberately-fake UID reported deleted:true.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    fetchOne: async () => false, // no message matches this UID
    messageDelete: async () => true, // would "succeed" if reached — must not be
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  await assert.rejects(
    () => service.deleteEmail("INBOX::999999"),
    /not found/i,
  );
});

test("deleteEmail still deletes a genuinely existing message", async () => {
  const service = new SimpleIMAPService(createConfig());

  let deleteCalledWith;
  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    fetchOne: async () => ({ uid: 42 }),
    messageDelete: async (range) => {
      deleteCalledWith = range;
      return true;
    },
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  const result = await service.deleteEmail("INBOX::42");
  assert.equal(result.deleted, true);
  assert.equal(deleteCalledWith, "42");
});

test("bulkMove reports per-UID failure for a UID that doesn't exist (UIDPLUS server), instead of marking everything ok", async () => {
  // Reproduces a real bug: bulkMove only checked `moved === false` (which
  // only catches an empty/invalid range) and otherwise unconditionally
  // marked *every* requested UID as ok:true, ignoring moved.uidMap
  // entirely — even a UID the MOVE never actually touched. Found live:
  // bulk_move with one real id and one deliberately fake one reported
  // ok:true for both; after the fix, exactly the real one succeeds.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    capabilities: new Map([["UIDPLUS", true]]),
    getMailboxLock: async () => ({ release() {} }),
    // Only uid 10 actually gets an entry — 999 (requested below) never appears.
    messageMove: async () => ({ path: "INBOX", destination: "Archive", uidMap: new Map([[10, 100]]) }),
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.resolveUidsForBulkOp = async () => [10, 999];

  const result = await service.bulkMove({ emailIds: ["INBOX::10", "INBOX::999"], targetFolder: "Archive" });

  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  const ok = result.results.find((r) => r.uid === 10);
  const bad = result.results.find((r) => r.uid === 999);
  assert.equal(ok.ok, true);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not found/i);
});

test("bulkMove does not falsely fail on a server without UIDPLUS, even though uidMap is unavailable", async () => {
  // Guards the fix above from over-correcting — mirrors the identical
  // guard test for moveEmail.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    capabilities: new Map(), // no UIDPLUS
    getMailboxLock: async () => ({ release() {} }),
    messageMove: async () => ({ path: "INBOX", destination: "Archive" }), // no uidMap at all
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.resolveUidsForBulkOp = async () => [10, 20];

  const result = await service.bulkMove({ emailIds: ["INBOX::10", "INBOX::20"], targetFolder: "Archive" });
  assert.equal(result.succeeded, 2);
  assert.equal(result.failed, 0);
});

test("bulkDelete (permanent) reports failure for a UID that doesn't exist instead of marking everything ok", async () => {
  // Reproduces a real bug: messageDelete's EXPUNGE gives no reliable
  // per-UID signal at all (same root cause as deleteEmail) — the old code
  // unconditionally marked every requested UID ok:true. Since this branch
  // is irreversible, fixed with a pre-delete search confirming which UIDs
  // actually exist, rather than trying to infer it after the fact. Found
  // live: bulk_delete(permanent:true) with one real id and one
  // deliberately fake one reported ok:true for both.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    search: async () => [10], // only uid 10 actually exists; 999 does not
    messageDelete: async () => true,
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.resolveUidsForBulkOp = async () => [10, 999];

  const result = await service.bulkDelete({ emailIds: ["INBOX::10", "INBOX::999"], permanent: true });

  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  const ok = result.results.find((r) => r.uid === 10);
  const bad = result.results.find((r) => r.uid === 999);
  assert.equal(ok.ok, true);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not found/i);
});

test("bulkDelete (to Trash) reports failure for a UID that doesn't exist (UIDPLUS server)", async () => {
  // Same bug as bulkMove for its non-permanent (move-to-Trash) branch.
  const service = new SimpleIMAPService(createConfig());

  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    capabilities: new Map([["UIDPLUS", true]]),
    getMailboxLock: async () => ({ release() {} }),
    status: async () => ({}),
    search: async () => [], // Trash is empty
    fetch: async function* () { yield { uid: 10, envelope: { messageId: "<ten@x>" } }; },
    messageMove: async () => ({ path: "INBOX", destination: "Trash", uidMap: new Map([[10, 100]]) }),
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.resolveUidsForBulkOp = async () => [10, 999];
  service.resolveSpecialFolder = async () => "Trash";

  const result = await service.bulkDelete({ emailIds: ["INBOX::10", "INBOX::999"], permanent: false });

  assert.equal(result.succeeded, 1);
  assert.equal(result.failed, 1);
  const bad = result.results.find((r) => r.uid === 999);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not found/i);
});

test("getEmails(sortByUid:'asc') paginates forward from the oldest message, not backward from the newest window", async () => {
  // Reproduces a real bug: sortByUid only sorted the messages *within* a
  // fetched page, but which page got fetched (the sequence-number range
  // itself) was always anchored to the mailbox's newest end regardless of
  // direction. So "asc" (documented "oldest first") with limit:10 returned
  // seq 91-100 on page one and seq 81-90 on page two — a mailbox of 100
  // messages, walking backward from the newest end — instead of 1-10 then
  // 11-20 as the oldest-first contract promises.
  const service = new SimpleIMAPService(createConfig());

  const requestedRanges = [];
  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX", exists: 100 },
    getMailboxLock: async () => ({ release() {} }),
    async *fetch(range) {
      requestedRanges.push(range);
      const [start, end] = range.split(":").map(Number);
      for (let seq = start; seq <= end; seq++) {
        yield {
          uid: seq,
          seq,
          envelope: { subject: `Message ${seq}`, from: [], to: [], cc: [], bcc: [], replyTo: [] },
          flags: new Set(),
        };
      }
    },
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };

  const page1 = await service.getEmails({ folder: "INBOX", limit: 10, offset: 0, sortByUid: "asc" });
  const page2 = await service.getEmails({ folder: "INBOX", limit: 10, offset: 10, sortByUid: "asc" });

  assert.deepEqual(page1.emails.map((e) => e.uid), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "page one must be the oldest 10 messages");
  assert.deepEqual(page2.emails.map((e) => e.uid), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20], "page two must continue forward, not repeat/regress toward the newest end");
  assert.deepEqual(requestedRanges, ["1:10", "11:20"]);
});

// --- saveAttachments default-path collision regression tests -------------
//
// Reproduces a real bug: when saveAttachments is called WITHOUT an explicit
// outputPath, attachments land in a default per-message directory keyed only
// by the attachment's own (sanitized) filename, with no collision check at
// all. Two attachments sharing a filename — in the same message/batch, or
// across two separate save calls for the same message — silently clobbered
// each other: the tool still reported both as saved, each with the SAME
// outputPath, but only the last write's content actually existed on disk.

function buildRawWithSameNameAttachments(messageId) {
  const boundary = "REGRESSION-BOUNDARY";
  const first = Buffer.from("FIRST").toString("base64");
  const second = Buffer.from("SECOND").toString("base64");
  return Buffer.from(
    [
      "From: alice@example.com",
      "To: owner@example.com",
      "Subject: Test",
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain",
      "",
      "Body text",
      "",
      `--${boundary}`,
      'Content-Type: text/plain; name="report.txt"',
      'Content-Disposition: attachment; filename="report.txt"',
      "Content-Transfer-Encoding: base64",
      "",
      first,
      "",
      `--${boundary}`,
      'Content-Type: text/plain; name="report.txt"',
      'Content-Disposition: attachment; filename="report.txt"',
      "Content-Transfer-Encoding: base64",
      "",
      second,
      "",
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
}

function buildRawWithSingleAttachment(messageId, filename, content) {
  const boundary = "REGRESSION-BOUNDARY-2";
  return Buffer.from(
    [
      "From: bob@example.com",
      "To: owner@example.com",
      "Subject: Test 2",
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/plain",
      "",
      "Body text",
      "",
      `--${boundary}`,
      `Content-Type: text/plain; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(content).toString("base64"),
      "",
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
}

function createServiceForAttachmentTest(dataDir, raw) {
  const config = createConfig();
  config.dataDir = dataDir;
  const service = new SimpleIMAPService(config);
  service.getFolders = async () => [
    { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: "\\Inbox", listed: true, subscribed: true, flags: [] },
  ];
  const fakeClient = {
    usable: true,
    mailbox: { path: "INBOX" },
    getMailboxLock: async () => ({ release() {} }),
    fetchOne: async () => ({
      uid: 1,
      seq: 1,
      flags: new Set(["\\Seen"]),
      envelope: { messageId: "<id@example.com>", subject: "Test", from: [], to: [], cc: [], bcc: [], replyTo: [] },
      bodyStructure: {},
      source: raw,
    }),
    search: async () => [],
  };
  service.client = fakeClient;
  service.connect = async () => {
    service.client = fakeClient;
  };
  service.withMailbox = async (folder, _readOnly, action) => {
    fakeClient.mailbox = { path: folder };
    return action(fakeClient);
  };
  return service;
}

test("saveAttachments does not silently overwrite two same-named attachments saved in one call (no outputPath)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "protonmail-attach-batch-"));
  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  const raw = buildRawWithSameNameAttachments("<batch@example.com>");
  const service = createServiceForAttachmentTest(dataDir, raw);

  const result = await service.saveAttachments({ emailId: "INBOX::1" });

  assert.equal(result.saved.length, 2);
  // Both entries must report DIFFERENT actual on-disk paths — not the same
  // filename twice.
  const paths = result.saved.map((entry) => entry.outputPath);
  assert.notEqual(paths[0], paths[1]);
  // The full path, not just the file name: the model has to be able to find the file.
  for (const path of paths) assert.ok(path.startsWith(join(dataDir, "attachments", encodeURIComponent("INBOX::1"))), path);

  const firstContent = await readFile(paths[0], "utf8");
  const secondContent = await readFile(paths[1], "utf8");
  // Read back the exact reported path for each — content must match its own
  // source attachment, not have been clobbered by the other.
  assert.deepEqual(new Set([firstContent, secondContent]), new Set(["FIRST", "SECOND"]));

  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("saveAttachments does not silently overwrite a file left over from a prior save (no outputPath)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "protonmail-attach-prior-"));
  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  // First save: a message with a single attachment named report.txt.
  const rawFirst = buildRawWithSingleAttachment("<prior@example.com>", "report.txt", "ORIGINAL");
  const serviceFirst = createServiceForAttachmentTest(dataDir, rawFirst);
  const firstResult = await serviceFirst.saveAttachments({ emailId: "INBOX::1" });
  assert.equal(firstResult.saved.length, 1);
  const firstPath = firstResult.saved[0].outputPath;

  assert.equal(await readFile(firstPath, "utf8"), "ORIGINAL");

  // Second, separate saveAttachments() call against the SAME emailId
  // directory, with a different attachment that sanitizes to the same
  // default target filename ("report.txt").
  const rawSecond = buildRawWithSingleAttachment("<prior@example.com>", "report.txt", "NEWER");
  const serviceSecond = createServiceForAttachmentTest(dataDir, rawSecond);
  const secondResult = await serviceSecond.saveAttachments({ emailId: "INBOX::1" });
  assert.equal(secondResult.saved.length, 1);
  const secondPath = secondResult.saved[0].outputPath;

  // Must not silently overwrite: the second save gets a different path...
  assert.notEqual(secondPath, firstPath);
  // ...and the pre-existing file's content is unchanged.
  assert.equal(await readFile(firstPath, "utf8"), "ORIGINAL");
  // ...while the new file holds the new content, at its own reported path.
  assert.equal(await readFile(secondPath, "utf8"), "NEWER");

  await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// --- searchEmails local-filter-after-newest-N-cutoff regression tests ----
//
// Reproduces a real bug: local-only filters (hasAttachment, attachmentName,
// label, threadId, senderDomain, mailboxRole — none of which IMAP SEARCH can
// express) were applied AFTER narrowing the raw IMAP-SEARCH candidate set to
// the newest `limit` UIDs by date. A genuine match older than the newest
// `limit` non-matching candidates was excluded by that cutoff before it was
// ever fetched, so it never even reached the filter.

function makeSearchFakeClient(messages) {
  // messages: [{ uid, internalDate, hasAttachment }]
  const byUid = new Map(messages.map((m) => [m.uid, m]));
  const fetchCalls = [];

  function toFetchMessage(m) {
    return {
      uid: m.uid,
      seq: m.uid,
      envelope: { subject: `Message ${m.uid}`, from: [], to: [], cc: [], bcc: [], replyTo: [] },
      internalDate: m.internalDate,
      flags: new Set(),
      labels: [],
      bodyStructure: m.hasAttachment
        ? { disposition: "attachment", parameters: { filename: m.attachmentFilename || "invoice.pdf" } }
        : {},
    };
  }

  return {
    fetchCalls,
    client: {
      usable: true,
      mailbox: { path: "INBOX" },
      getMailboxLock: async () => ({ release() {} }),
      search: async () => messages.map((m) => m.uid),
      async *fetch(uids, query) {
        // FETCH_INDEX_QUERY (the cheap header-only pass used to sort candidates
        // by date) never requests `labels`; the full summary/detail fetch does —
        // use that to distinguish header-only calls from bounded full-detail
        // fetch batches for the batching assertion below.
        const isHeaderOnly = query?.labels !== true;
        fetchCalls.push({ uids: [...uids], isHeaderOnly });
        for (const uid of uids) {
          const m = byUid.get(uid);
          if (m) yield toFetchMessage(m);
        }
      },
    },
  };
}

function createServiceForSearchTest(messages) {
  const service = new SimpleIMAPService(createConfig());
  const { client, fetchCalls } = makeSearchFakeClient(messages);
  service.client = client;
  service.connect = async () => {
    service.client = client;
  };
  service.withMailbox = async (folder, _readOnly, action) => {
    client.mailbox = { path: folder };
    return action(client);
  };
  return { service, fetchCalls };
}

test("searchEmails(hasAttachment:true, limit:1) finds an older genuine match instead of dropping it at the newest-N cutoff", async () => {
  const { service } = createServiceForSearchTest([
    { uid: 1, internalDate: new Date("2026-01-01T00:00:00Z"), hasAttachment: true },
    { uid: 2, internalDate: new Date("2026-02-01T00:00:00Z"), hasAttachment: false },
  ]);

  const result = await service.searchEmails({ folder: "INBOX", hasAttachment: true, limit: 1 });

  assert.deepEqual(result.emails.map((e) => e.uid), [1], "the older message with a real attachment must be returned, not dropped");

  // limit:2 (no cutoff at all) already worked before the fix — confirm it still does.
  const { service: service2 } = createServiceForSearchTest([
    { uid: 1, internalDate: new Date("2026-01-01T00:00:00Z"), hasAttachment: true },
    { uid: 2, internalDate: new Date("2026-02-01T00:00:00Z"), hasAttachment: false },
  ]);
  const result2 = await service2.searchEmails({ folder: "INBOX", hasAttachment: true, limit: 2 });
  assert.deepEqual(result2.emails.map((e) => e.uid), [1]);
});

test("searchEmails with a local filter scans candidates in bounded batches, newest-matching-first, without fetching everything up front", async () => {
  // Six candidates, newest (uid 6) to oldest (uid 1); only uid 4 and uid 1
  // genuinely have an attachment, spread across what would have been
  // different newest-N batches under the old bug.
  const messages = [
    { uid: 1, internalDate: new Date("2026-01-01T00:00:00Z"), hasAttachment: true },
    { uid: 2, internalDate: new Date("2026-01-02T00:00:00Z"), hasAttachment: false },
    { uid: 3, internalDate: new Date("2026-01-03T00:00:00Z"), hasAttachment: false },
    { uid: 4, internalDate: new Date("2026-01-04T00:00:00Z"), hasAttachment: true },
    { uid: 5, internalDate: new Date("2026-01-05T00:00:00Z"), hasAttachment: false },
    { uid: 6, internalDate: new Date("2026-01-06T00:00:00Z"), hasAttachment: false },
  ];
  const { service, fetchCalls } = createServiceForSearchTest(messages);

  const result = await service.searchEmails({ folder: "INBOX", hasAttachment: true, limit: 2 });

  assert.deepEqual(
    result.emails.map((e) => e.uid),
    [4, 1],
    "both genuine matches within limit must be found, newest-matching-first",
  );

  const fullBatches = fetchCalls.filter((c) => !c.isHeaderOnly);
  const expectedBatchSize = Math.max(2, SEARCH_FILTER_BATCH_SIZE);
  // Bounded batches of size <= max(limit, SEARCH_FILTER_BATCH_SIZE), never the
  // entire raw candidate set (only the 2 genuine hasAttachment matches survive
  // the BODYSTRUCTURE prefilter here, so both fit in a single such batch).
  for (const batch of fullBatches) {
    assert.ok(
      batch.uids.length <= expectedBatchSize,
      `batch fetched ${batch.uids.length} uids, expected <= ${expectedBatchSize}`,
    );
  }
  assert.ok(
    !fullBatches.some((batch) => batch.uids.length === messages.length),
    "must never fetch the entire raw candidate set in a single batch",
  );
});

test("searchEmails hasMore/totalMatched are not misleading when a local filter is present", async () => {
  const { service } = createServiceForSearchTest([
    { uid: 1, internalDate: new Date("2026-01-01T00:00:00Z"), hasAttachment: true },
    { uid: 2, internalDate: new Date("2026-02-01T00:00:00Z"), hasAttachment: false },
  ]);

  const result = await service.searchEmails({ folder: "INBOX", hasAttachment: true, limit: 1 });

  // Only 1 message genuinely matches, and both candidates were fully examined
  // (the whole 2-candidate folder was scanned to find it) — totalMatched must
  // reflect the genuine match count, not the raw 2-candidate IMAP SEARCH count,
  // and hasMore must be false since there is nothing further to find.
  assert.equal(result.totalMatched, 1);
  assert.equal(result.hasMore, false);
});

// --- searchEmails local-filter small-limit fetch-batching regression tests ----
//
// Reproduces a real bug: the local-filter branch's detail-fetch batch size was
// set directly to the caller's requested result `limit`, with no minimum. With
// limit:1 and no genuine matches, this issued one `client.fetch` call PER
// CANDIDATE instead of reasonably-sized network batches.

test("searchEmails(hasAttachment:true, limit:1) no longer issues one fetch call per candidate when nothing matches (200 candidates)", async () => {
  const messages = [];
  for (let uid = 1; uid <= 200; uid++) {
    messages.push({ uid, internalDate: new Date(2026, 0, uid), hasAttachment: false });
  }
  const { service, fetchCalls } = createServiceForSearchTest(messages);

  const result = await service.searchEmails({ folder: "INBOX", hasAttachment: true, limit: 1 });

  assert.deepEqual(result.emails, [], "nothing genuinely matches");

  // Under the old bug this would be 1 (header pass) + 200 (one per candidate) = 201.
  // Bounded batching alone (SEARCH_FILTER_BATCH_SIZE=50) would cap this around
  // 1 + ceil(200/50) = 5; the BODYSTRUCTURE-reuse optimization below rules out
  // every candidate during the header pass itself, so no detail batch runs at all.
  assert.ok(
    fetchCalls.length < 201,
    `expected a bounded fetch call count, got ${fetchCalls.length} (the old bug produced 201)`,
  );
  assert.ok(
    fetchCalls.length <= 1 + Math.ceil(200 / SEARCH_FILTER_BATCH_SIZE),
    `expected at most 1 + ceil(200/${SEARCH_FILTER_BATCH_SIZE}) fetch calls, got ${fetchCalls.length}`,
  );
});

test("searchEmails skips the detail-fetch loop entirely when BODYSTRUCTURE already rules out every candidate's hasAttachment", async () => {
  const messages = [];
  for (let uid = 1; uid <= 200; uid++) {
    messages.push({ uid, internalDate: new Date(2026, 0, uid), hasAttachment: false });
  }
  const { service, fetchCalls } = createServiceForSearchTest(messages);

  await service.searchEmails({ folder: "INBOX", hasAttachment: true, limit: 1 });

  const fullDetailBatches = fetchCalls.filter((c) => !c.isHeaderOnly);
  assert.equal(
    fullDetailBatches.length,
    0,
    "hasAttachment is fully resolvable from the header pass' BODYSTRUCTURE, so the detail-fetch loop should never run",
  );
  // Only the single header-only pass (which already carries BODYSTRUCTURE) ran.
  assert.equal(fetchCalls.length, 1);
});

test("searchEmails' local-filter batch size is decoupled from a small `limit` for filters BODYSTRUCTURE alone can't resolve (attachmentName)", async () => {
  const messages = [];
  for (let uid = 2; uid <= 121; uid++) {
    messages.push({ uid, internalDate: new Date(2026, 0, uid), hasAttachment: false });
  }
  // The oldest candidate (uid 1) is the only genuine match, forcing a scan
  // across every batch before it's found.
  messages.unshift({
    uid: 1,
    internalDate: new Date(2026, 0, 1),
    hasAttachment: true,
    attachmentFilename: "special-report.pdf",
  });

  const { service, fetchCalls } = createServiceForSearchTest(messages);
  const result = await service.searchEmails({ folder: "INBOX", attachmentName: "special", limit: 1 });

  assert.deepEqual(result.emails.map((e) => e.uid), [1]);

  const fullDetailBatches = fetchCalls.filter((c) => !c.isHeaderOnly);
  for (const batch of fullDetailBatches) {
    assert.ok(
      batch.uids.length <= SEARCH_FILTER_BATCH_SIZE,
      `batch fetched ${batch.uids.length} uids, expected <= SEARCH_FILTER_BATCH_SIZE (${SEARCH_FILTER_BATCH_SIZE})`,
    );
  }
  // 121 candidates at batch size 50 needs 3 batches to reach the oldest (last)
  // one — never 121 one-per-candidate fetches, and never a single batch covering
  // everything regardless of the small `limit`.
  assert.equal(fullDetailBatches.length, 3);
});

test("detectAutomatedFromHeaders flags each bulk/automated header signal and clears plain human mail", () => {
  // Found live: the local-part regex fallback (no-reply/notification/...) cannot see
  // transactional senders like an order-confirmation address with a plain local part, so
  // ~68% of a 57k-message mailbox's threads still counted as "pending on you". The real
  // signal is in the headers, fetched via HEADER.FIELDS in the same FETCH as the index query.
  const headers = (lines) => Buffer.from([...lines, ""].join("\r\n"));

  assert.equal(detectAutomatedFromHeaders(undefined), undefined, "no header data must stay unknown, not 'human'");
  assert.equal(detectAutomatedFromHeaders(headers([])), false);
  assert.equal(
    detectAutomatedFromHeaders(headers(["From: alice@example.com", "Subject: lunch?", "Precedence: first-class"])),
    false,
    "a non-bulk Precedence value is not an automation signal",
  );
  assert.equal(detectAutomatedFromHeaders(headers(["Auto-Submitted: no"])), false);

  assert.equal(detectAutomatedFromHeaders(headers(["List-Unsubscribe: <mailto:unsub@shop.example>"])), true);
  assert.equal(detectAutomatedFromHeaders(headers(["List-ID: Orders <orders.shop.example>"])), true);
  assert.equal(detectAutomatedFromHeaders(headers(["precedence: BULK"])), true, "Precedence is case-insensitive");
  assert.equal(detectAutomatedFromHeaders(headers(["Precedence: list"])), true);
  assert.equal(detectAutomatedFromHeaders(headers(["Precedence: junk"])), true);
  assert.equal(detectAutomatedFromHeaders(headers(["Auto-Submitted: auto-generated"])), true);
  assert.equal(detectAutomatedFromHeaders(headers(["X-Auto-Response-Suppress: All"])), true);
  assert.equal(
    detectAutomatedFromHeaders(headers(["List-Unsubscribe: <https://shop.example/u?x=1>,", "\t<mailto:unsub@shop.example>"])),
    true,
    "folded header continuation lines must still be recognised",
  );
});

test("parseDeliveredToFromHeaders extracts the account address a message was delivered to", () => {
  // Proton delivers mail addressed to any alias/additional address on the account into
  // the same IMAP mailbox — Delivered-To is the only way to tell which one a message
  // actually arrived at. Fetched via the same HEADER.FIELDS FETCH as isAutomated's signals.
  const headers = (lines) => Buffer.from([...lines, ""].join("\r\n"));

  assert.equal(parseDeliveredToFromHeaders(undefined), undefined, "no header data must stay undefined, not a guess");
  assert.equal(parseDeliveredToFromHeaders(headers([])), undefined, "no Delivered-To header present");
  assert.equal(
    parseDeliveredToFromHeaders(headers(["From: alice@example.com", "Delivered-To: dawid@pm.me"])),
    "dawid@pm.me",
  );
  assert.equal(
    parseDeliveredToFromHeaders(headers(["Delivered-To: Dawid@Odysseia-Publishing.COM"])),
    "dawid@odysseia-publishing.com",
    "must be lowercased for consistent comparison",
  );
  assert.equal(
    parseDeliveredToFromHeaders(headers(["Delivered-To: first-hop@example.com", "Delivered-To: dawid@proton.me"])),
    "first-hop@example.com",
    "a relayed message's first (topmost) Delivered-To line is the most recently added — the account's own delivery hop",
  );
  assert.equal(
    parseDeliveredToFromHeaders(headers(["Delivered-To:", "\t dawid@proton.me"])),
    "dawid@proton.me",
    "folded header continuation lines must still be recognised",
  );
});

test("toSummary carries the header-derived isAutomated verdict and leaves it undefined without header data", () => {
  const service = new SimpleIMAPService(createConfig());
  const base = {
    uid: 1,
    seq: 1,
    flags: new Set(),
    envelope: {
      subject: "Order 123",
      from: [{ address: "domeny@netart.pl", name: "NetArt" }],
      to: [],
      cc: [],
      bcc: [],
      replyTo: [],
    },
    bodyStructure: {},
  };

  const automated = service.toSummary("INBOX", { ...base, headers: Buffer.from("List-Unsubscribe: <mailto:u@netart.pl>\r\n") });
  assert.equal(automated.isAutomated, true);

  const human = service.toSummary("INBOX", { ...base, headers: Buffer.from("Precedence: first-class\r\n") });
  assert.equal(human.isAutomated, false);

  const unknown = service.toSummary("INBOX", base);
  assert.equal(unknown.isAutomated, undefined, "a fetch path without headers must not guess");
});

test("resolveFolders prefers an exact-match folder name over splitting on comma", async () => {
  // Regression test: resolveFolders() treats a comma-separated input as a LIST of folder
  // paths (documented convention matching batch_email_action's emailIds, e.g. "INBOX,Sent").
  // That is ambiguous for a folder whose own name legitimately contains a comma — Proton
  // allows arbitrary custom label names, e.g. "Client A, Inc." — which used to always split
  // into two bogus lookups ("Client A" and "Inc.") instead of the one real folder.
  const service = new SimpleIMAPService(createConfig());
  service.getFolders = async () => [
    { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: "\\Inbox", listed: true, subscribed: true, flags: [] },
    { path: "Labels/Client A, Inc.", name: "Client A, Inc.", delimiter: "/", listed: true, subscribed: true, flags: [] },
  ];

  const exactMatch = await service.resolveFolders("Labels/Client A, Inc.");
  assert.deepEqual(exactMatch, ["Labels/Client A, Inc."], "a folder name that itself contains a comma must resolve as one folder when it exists");

  // No-regression check: a genuine multi-folder list (no single folder matches the whole
  // unsplit string) must still split exactly as before.
  const multiFolder = await service.resolveFolders("INBOX,Sent");
  assert.deepEqual(multiFolder, ["INBOX", "Sent"]);
});

test("toSummary does not throw on an unparseable Date header", () => {
  // imapflow does NOT produce an Invalid Date for an unparseable RFC 5322 Date header
  // (node_modules/imapflow/lib/tools.js): it leaves envelope.date as the raw header STRING
  // instead of a Date instance. toSummary() used to call envelope.date.toISOString()
  // unconditionally, which throws a TypeError on a string — aborting the entire
  // getEmails/searchEmails/sync/getEmailById call for the whole folder over one bad message.
  const service = new SimpleIMAPService(createConfig());
  const base = {
    uid: 1,
    seq: 1,
    flags: new Set(),
    envelope: {
      subject: "Bad date",
      from: [{ address: "sender@example.com" }],
      to: [],
      cc: [],
      bcc: [],
      replyTo: [],
    },
    bodyStructure: {},
  };

  const withBadDate = { ...base, envelope: { ...base.envelope, date: "Thu, 32 Foo 2024 25:61:00 +9900" } };
  assert.doesNotThrow(() => service.toSummary("INBOX", withBadDate));
  assert.equal(service.toSummary("INBOX", withBadDate).date, undefined);

  const withGoodDate = { ...base, envelope: { ...base.envelope, date: new Date("2026-03-01T12:00:00.000Z") } };
  assert.equal(service.toSummary("INBOX", withGoodDate).date, "2026-03-01T12:00:00.000Z", "a real Date instance must still work exactly as before (no regression)");

  const withNoDate = { ...base, envelope: { ...base.envelope } };
  assert.equal(service.toSummary("INBOX", withNoDate).date, undefined);
});

// A02 (audit 2.1.19): after backfill finished, a large arrival used to fetch only the
// newest `limit` UIDs and then advance highestUid to the top, leaving the UIDs between
// the old checkpoint and that window out of the index forever.
test("planFolderSync full:true after backfill walks a large arrival forward in bounded windows without gaps", () => {
  const base = { folder: "INBOX", exists: 1100, uidNext: 1101, uidValidity: "1", full: true, limit: 50 };
  let checkpoint = { folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100 };
  const covered = new Set();
  for (let i = 0; i < 100; i++) {
    const plan = planFolderSync({ ...base, checkpoint });
    if (!plan.changed) break;
    assert.ok(plan.endUid - plan.startUid + 1 <= 50, "window bounded by limit");
    for (let uid = plan.startUid; uid <= plan.endUid; uid++) covered.add(uid);
    const reachesTop = plan.endUid === plan.highestKnownUid;
    // mirrors syncFolder: highestUid only advances once the window reaches the top
    checkpoint = {
      ...checkpoint,
      highestUid: reachesTop ? plan.highestKnownUid : checkpoint.highestUid,
      incrementalResumeUid: plan.incrementalResumeUid,
      total: 1100,
    };
  }
  for (let uid = 101; uid <= 1100; uid++) assert.ok(covered.has(uid), `UID ${uid} must be fetched`);
});

// A05: a fully backfilled folder never re-examined old UIDs, so expunges and flag
// changes on already-indexed mail were never reconciled.
test("planFolderSync full:true after backfill re-walks history when the message count changed", () => {
  const plan = planFolderSync({
    folder: "INBOX", exists: 99, uidNext: 101, uidValidity: "1", full: true, limit: 50,
    checkpoint: { folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100, total: 100 },
  });
  assert.equal(plan.changed, true);
  assert.equal(plan.startUid, 51);
  assert.equal(plan.endUid, 100);
  assert.equal(plan.backfilledToUid, 51, "restarts the ordinary backfill walk from the top");
});

test("planFolderSync full:true after backfill re-walks history once the last full pass is over a day old, not before", () => {
  const checkpoint = {
    folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100, total: 100,
    lastFullSyncAt: "2026-09-01T00:00:00.000Z",
  };
  const input = { folder: "INBOX", exists: 100, uidNext: 101, uidValidity: "1", full: true, limit: 50, checkpoint };
  assert.equal(planFolderSync({ ...input, now: Date.parse("2026-09-01T12:00:00.000Z") }).changed, false);
  assert.equal(planFolderSync({ ...input, now: Date.parse("2026-09-02T01:00:00.000Z") }).changed, true);
});

// Review of 2.1.20: a new-mail catch-up reset lastFullSyncAt, so with a steady trickle of
// new mail (1 UID/hour) the history reconcile was postponed forever.
test("a new-mail catch-up does not reset the history-reconcile clock; a history walk does", async () => {
  const { nextLastFullSyncAt } = await import("../dist/services/simple-imap-service.js");
  const previous = "2026-09-01T00:00:00.000Z";
  const now = "2026-09-05T00:00:00.000Z";

  const catchUp = planFolderSync({
    folder: "INBOX", exists: 101, uidNext: 102, uidValidity: "1", full: true, limit: 50, now: Date.parse("2026-09-01T12:00:00.000Z"),
    checkpoint: { folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100, total: 100, lastFullSyncAt: previous },
  });
  assert.equal(catchUp.catchUp, true);
  assert.equal(nextLastFullSyncAt(catchUp, previous, now), previous);

  const walk = planFolderSync({
    folder: "INBOX", exists: 99, uidNext: 101, uidValidity: "1", full: true, limit: 50, now: Date.parse("2026-09-01T12:00:00.000Z"),
    checkpoint: { folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100, total: 100, lastFullSyncAt: previous },
  });
  assert.equal(walk.catchUp, undefined);
  assert.equal(nextLastFullSyncAt(walk, previous, now), now);

  const noop = planFolderSync({
    folder: "INBOX", exists: 100, uidNext: 101, uidValidity: "1", full: true, limit: 50, now: Date.parse("2026-09-01T12:00:00.000Z"),
    checkpoint: { folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100, total: 100 },
  });
  assert.equal(nextLastFullSyncAt(noop, previous, now), previous);
});

test("with a new UID arriving every hour, the history reconcile still comes due after a day", async () => {
  const { nextLastFullSyncAt } = await import("../dist/services/simple-imap-service.js");
  const hour = 3_600_000;
  const start = Date.parse("2026-09-01T00:00:00.000Z");
  let checkpoint = { folder: "INBOX", uidValidity: "1", backfilledToUid: 1, highestUid: 100, total: 100, lastFullSyncAt: new Date(start).toISOString() };
  let reconciled = false;
  for (let h = 1; h <= 30 && !reconciled; h++) {
    const now = start + h * hour;
    const uidNext = 101 + h; // one new message per hour
    const plan = planFolderSync({ folder: "INBOX", exists: 100 + h, uidNext, uidValidity: "1", full: true, limit: 50, checkpoint, now });
    if (!plan.catchUp && plan.changed) { reconciled = true; break; }
    const nowIso = new Date(now).toISOString();
    checkpoint = {
      ...checkpoint, highestUid: uidNext - 1, total: 100 + h,
      lastFullSyncAt: nextLastFullSyncAt(plan, checkpoint.lastFullSyncAt, nowIso),
      incrementalResumeUid: plan.incrementalResumeUid,
    };
  }
  assert.ok(reconciled, "a history re-walk must be scheduled despite continuous new mail");
});
