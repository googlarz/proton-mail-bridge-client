import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { LocalIndexService } from "../dist/services/local-index-service.js";
import { BackgroundSyncService } from "../dist/services/background-sync-service.js";
import { EmbeddingService } from "../dist/services/embedding-service.js";
import { SimpleIMAPService, planFolderSync } from "../dist/services/simple-imap-service.js";
import { SyncLeader } from "../dist/services/sync-leader.js";
import { ensureFreshLocalIndex } from "../dist/tools/index-refresh.js";
import { handleDiagnosticTool } from "../dist/tools/diagnostics.js";
import { createEmailId } from "../dist/utils/helpers.js";

function createConfig(dataDir, extra = {}) {
  return {
    smtp: { host: "127.0.0.1", port: 1025, secure: false, username: "owner@example.com", password: "x" },
    imap: { host: "127.0.0.1", port: 1143, secure: false, username: "owner@example.com", password: "x" },
    dataDir,
    debug: false,
    cacheEnabled: true,
    analyticsEnabled: true,
    autoSync: true,
    syncInterval: 5,
    runtime: { startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false, autoSyncLimitPerFolder: 100, idleWatchEnabled: false, idleMaxSeconds: 30 },
    ...extra,
  };
}

async function withDir(fn) {
  const dataDir = await mkdtemp(join(tmpdir(), "index-review-"));
  const services = [];
  const open = () => {
    const service = new LocalIndexService(createConfig(dataDir));
    services.push(service);
    return service;
  };
  try {
    await fn({ dataDir, open });
  } finally {
    for (const service of services) await service.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const INBOX = { path: "INBOX", name: "INBOX", delimiter: "/", specialUse: "\\Inbox", listed: true, subscribed: true, flags: [] };
const SENT = { path: "Sent", name: "Sent", delimiter: "/", specialUse: "\\Sent", listed: true, subscribed: true, flags: [] };

function mail(uid, extra = {}) {
  const folder = extra.folder ?? "INBOX";
  return {
    id: createEmailId(folder, uid, extra.uidValidity ?? "1"),
    folder,
    uid,
    seq: uid,
    messageId: `<m${uid}-${extra.uidValidity ?? "1"}@example.com>`,
    references: [],
    subject: `subject ${uid}`,
    from: [{ address: "alice@example.com" }],
    to: [{ address: "owner@example.com" }],
    cc: [],
    bcc: [],
    replyTo: [],
    date: "2026-12-01T10:00:00.000Z",
    internalDate: "2026-12-01T10:00:00.000Z",
    isRead: false,
    isStarred: false,
    flags: [],
    preview: `body ${uid}`,
    hasAttachments: false,
    attachments: [],
    labels: [],
    ...extra,
  };
}

function commit(service, emails, stat = {}, extra = {}) {
  return service.recordSnapshot({
    folders: [INBOX],
    emails,
    syncedAt: "2026-12-01T12:00:00.000Z",
    folderStats: [{ folder: "INBOX", uidValidity: "1", fetched: emails.length, total: emails.length, ...stat }],
    ...extra,
  });
}

function sql(dataDir, fn) {
  const db = new Database(join(dataDir, "mail-index.sqlite"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const ftsRows = (dataDir) => sql(dataDir, (db) => db.prepare("SELECT rowid AS id, email_id FROM messages_fts ORDER BY rowid").all());
const storedUids = (dataDir) => sql(dataDir, (db) => db.prepare("SELECT uid FROM messages ORDER BY uid").all().map((row) => row.uid));

test("S5: a flags-only refresh leaves the full-text row alone, and deleting a message removes it", async () => {
  await withDir(async ({ dataDir, open }) => {
    const service = open();
    await commit(service, [mail(1), mail(2)]);
    const before = ftsRows(dataDir);
    await commit(service, [mail(1, { isRead: true, flags: ["\\Seen"], preview: undefined })]);
    assert.deepEqual(ftsRows(dataDir), before);
    await commit(service, [mail(1, { subject: "renamed" })]);
    assert.equal(ftsRows(dataDir).length, 2);
    assert.equal((await service.search({ query: "renamed" })).total, 1);
    await commit(service, [], { flagSweep: { present: [1], unseen: [], flagged: [] }, uidNext: 3 });
    assert.deepEqual(ftsRows(dataDir).map((row) => row.email_id), [mail(1).id]);
  });
});

// What 2.25.4 leaves on disk: no rowid map, no delete trigger, full-text rows keyed only by email_id.
function downgradeTo2254(dataDir) {
  sql(dataDir, (db) => {
    db.exec(`
      DROP TRIGGER IF EXISTS messages_fts_cleanup;
      DROP TABLE IF EXISTS message_fts_rows;
      DELETE FROM metadata WHERE key IN ('ftsRowMapVersion', 'generationCheckVersion');
    `);
  });
}

test("S5/13: an index written by 2.25.4 is migrated in place, keeping its rows", async () => {
  await withDir(async ({ dataDir, open }) => {
    const first = open();
    await commit(first, [mail(1), mail(2), mail(3)]);
    await first.close();
    downgradeTo2254(dataDir);
    const before = ftsRows(dataDir);

    const service = open();
    assert.equal((await service.search({ query: "body" })).total, 3);
    assert.deepEqual(ftsRows(dataDir), before, "existing full-text rows are reused, not rebuilt");
    await commit(service, [mail(2, { subject: "changed" })]);
    assert.equal(ftsRows(dataDir).length, 3);
    await commit(service, [], { flagSweep: { present: [2, 3], unseen: [], flagged: [] }, uidNext: 4 });
    assert.deepEqual(ftsRows(dataDir).map((row) => row.email_id).sort(), [mail(2).id, mail(3).id].sort());
  });
});

test("S5: a full-text row rewritten by an older process sharing the index is replaced, not duplicated", async () => {
  await withDir(async ({ dataDir, open }) => {
    const service = open();
    await commit(service, [mail(1), mail(2)]);
    sql(dataDir, (db) => {
      db.prepare("DELETE FROM messages_fts WHERE email_id = ?").run(mail(1).id);
      db.prepare("INSERT INTO messages_fts (email_id, subject, preview, folder, labels, participants, attachment_names) VALUES (?, 'old', '', '', '', '', '')").run(mail(1).id);
    });
    await commit(service, [mail(1, { subject: "newer" })]);
    assert.equal(ftsRows(dataDir).filter((row) => row.email_id === mail(1).id).length, 1);
  });
});

test("S11: a flag sweep does not delete messages that arrived after it", async () => {
  await withDir(async ({ dataDir, open }) => {
    const service = open();
    await commit(service, [mail(1), mail(2), mail(5)]);
    await commit(service, [], { flagSweep: { present: [1], unseen: [1], flagged: [] }, uidNext: 3 });
    assert.deepEqual(storedUids(dataDir), [1, 5]);
  });
});

test("15: a flag sweep does not overwrite flags fetched later in the same snapshot", async () => {
  await withDir(async ({ open }) => {
    const service = open();
    await commit(service, [mail(10)]);
    await commit(service, [mail(10, { isRead: true, flags: ["\\Seen"] })], {
      flagSweep: { present: [10], unseen: [10], flagged: [] },
      uidNext: 11,
    });
    const [email] = (await service.search({})).emails;
    assert.equal(email.isRead, true);
    assert.deepEqual(email.flags, ["\\Seen"]);
  });
});

test("14: a metadata-only refresh keeps the stored References", async () => {
  await withDir(async ({ open }) => {
    const service = open();
    await commit(service, [mail(1, { references: ["<root@example.com>"] })]);
    await commit(service, [mail(1, { references: [], preview: undefined })]);
    const [email] = (await service.search({})).emails;
    assert.deepEqual(email.references, ["<root@example.com>"]);
  });
});

test("13: two UIDVALIDITY changes in a row leave only the newest generation", async () => {
  await withDir(async ({ dataDir, open }) => {
    const service = open();
    for (const generation of ["1", "2", "3"]) {
      await commit(service, [mail(1, { uidValidity: generation })], { uidValidity: generation });
    }
    const ids = sql(dataDir, (db) => db.prepare("SELECT email_id FROM messages").all().map((row) => row.email_id));
    assert.deepEqual(ids, [mail(1, { uidValidity: "3" }).id]);
    assert.equal((await service.getSyncCheckpointMap()).INBOX.uidValidity, "3");
    assert.equal(ftsRows(dataDir).length, 1);
  });
});

test("13: stale generations left by 2.25.4 are removed on open, or on the next sync when the checkpoint has none", async () => {
  for (const storedValidity of ["3", null]) {
    await withDir(async ({ dataDir, open }) => {
      const first = open();
      await commit(first, [mail(1, { uidValidity: "3" })], { uidValidity: "3" });
      await first.close();
      downgradeTo2254(dataDir);
      sql(dataDir, (db) => {
        db.prepare("UPDATE sync_state SET uid_validity = ?").run(storedValidity);
        const columns = db.prepare("PRAGMA table_info(messages)").all().map((column) => column.name);
        const rest = columns.filter((name) => name !== "email_id").join(", ");
        db.prepare(`INSERT INTO messages (email_id, ${rest}) SELECT ?, ${rest} FROM messages`).run(mail(1, { uidValidity: "2" }).id);
      });
      const service = open();
      await commit(service, [], { uidValidity: "3" });
      const ids = sql(dataDir, (db) => db.prepare("SELECT email_id FROM messages").all().map((row) => row.email_id));
      assert.deepEqual(ids, [mail(1, { uidValidity: "3" }).id], `checkpoint generation ${storedValidity}`);
    });
  }
});

test("16: per-folder commits followed by the folder list leave Sent marked as indexed", async () => {
  await withDir(async ({ dataDir }) => {
    const service = new LocalIndexService(createConfig(dataDir, { autoSync: false }));
    const sent = mail(1, { folder: "Sent", from: [{ address: "owner@example.com" }], to: [{ address: "bob@example.com" }] });
    const syncedAt = "2026-12-01T12:00:00.000Z";
    await service.recordSnapshot({ folders: [], emails: [sent], syncedAt, folderStats: [{ folder: "Sent", uidValidity: "1", fetched: 1, total: 1, lastSyncAt: syncedAt }] });
    await service.recordSnapshot({ folders: [INBOX, SENT], folderListComplete: true, emails: [], syncedAt, folderStats: [] });
    assert.equal(await service.hasSentTo(["owner@example.com"], "bob@example.com", "2026-01-01T00:00:00.000Z"), true);
    const { folders } = await service.getStatus();
    assert.ok(folders.find((folder) => folder.path === "Sent")?.lastIndexedAt);
    await service.close();
  });
});

function snapshotOf(emails, stat) {
  return {
    syncedAt: "2026-12-01T12:00:00.000Z",
    full: false,
    folders: [INBOX],
    folderStats: [{ folder: "INBOX", uidValidity: "1", ...stat }],
    emails,
  };
}

test("12: a refresh that was in flight when the index was cleared commits nothing", async () => {
  await withDir(async ({ open }) => {
    const service = open();
    await commit(service, [mail(1)]);
    const imap = {
      async collectEmailsForIndex() {
        await service.clear();
        return snapshotOf([mail(1)], { fetched: 1, total: 1 });
      },
    };
    await ensureFreshLocalIndex(imap, service);
    assert.equal((await service.getStatus()).storedMessageCount, 0);
    await new BackgroundSyncService(createConfig(service.config.dataDir), imap, service).runNow("manual");
    assert.equal((await service.getStatus()).storedMessageCount, 0);
  });
});

test("12: another process sharing the data directory stops serving cleared mail", async () => {
  await withDir(async ({ open }) => {
    const first = open();
    const second = open();
    await commit(first, [mail(1)]);
    assert.equal((await second.search({})).total, 1);
    // Windows cannot delete a database another process has open: clear() says so and nothing is removed, as in 2.25.4.
    if (process.platform === "win32") {
      await assert.rejects(first.clear(), /EBUSY/);
      assert.equal((await second.search({})).total, 1);
      return;
    }
    await first.clear();
    assert.equal((await second.search({})).total, 0);
  });
});

test("12: an embedding build running during clear_index does not put the vectors back", async () => {
  await withDir(async ({ dataDir, open }) => {
    const service = open();
    await commit(service, [mail(1)]);
    const embeddings = new EmbeddingService({ url: "http://127.0.0.1:11434/api/embed", model: "m", api: "ollama", allowRemote: false }, dataDir, service);
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      await service.clear();
      return new Response(JSON.stringify({ embeddings: [[1, 0]] }));
    };
    try {
      await embeddings.build();
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(existsSync(join(dataDir, "mail-embeddings.bin")), false);
  });
});

// An IMAP service that plans like the real one: headers (isAutomated) only outside an unchanged window.
function fakeMailbox(uids) {
  return {
    async collectEmailsForIndex({ checkpoints, full }) {
      const uidNext = Math.max(...uids) + 1;
      const plan = planFolderSync({ folder: "INBOX", exists: uids.length, uidNext, uidValidity: "1", full: Boolean(full), limit: 100, checkpoint: checkpoints?.INBOX });
      const detail = plan.strategy !== "incremental_window";
      const emails = uids
        .filter((uid) => uid >= plan.startUid && uid <= plan.endUid)
        .map((uid) => mail(uid, detail ? { isAutomated: false } : { preview: undefined }));
      return snapshotOf(emails, { uidNext, highestUid: plan.highestKnownUid, total: uids.length, fetched: emails.length, strategy: plan.strategy });
    },
  };
}

function automation(dataDir, imap, index) {
  const service = new BackgroundSyncService(createConfig(dataDir), imap, index);
  const seen = [];
  service.addNewMailHandler(async (emails) => { seen.push(...emails); });
  return { service, seen };
}

test("10: new mail indexed by a search refresh still reaches automation with its headers", async () => {
  await withDir(async ({ dataDir, open }) => {
    const index = open();
    const uids = [1];
    const imap = fakeMailbox(uids);
    const { service, seen } = automation(dataDir, imap, index);
    await service.runNow("manual");
    uids.push(2);
    await ensureFreshLocalIndex(imap, index, { folder: "INBOX" });
    seen.length = 0;
    await service.runNow("manual");
    assert.equal(seen.find((email) => email.uid === 2)?.isAutomated, false);

    seen.length = 0;
    await service.runNow("manual");
    assert.deepEqual(seen, [], "envelope-only summaries are never handed to automation");
  });
});

test("10: the same holds for mail indexed before the first background sync, also after a restart", async () => {
  await withDir(async ({ dataDir, open }) => {
    const imap = fakeMailbox([1, 2]);
    await ensureFreshLocalIndex(imap, open(), { folder: "INBOX" });
    const { service, seen } = automation(dataDir, imap, open());
    await service.runNow("manual");
    assert.equal(seen.find((email) => email.uid === 2)?.isAutomated, false);
  });
});

test("11: two contenders for a stale lease cannot both take it", async () => {
  await withDir(async ({ dataDir }) => {
    await writeFile(join(dataDir, "background-sync.lock"), JSON.stringify({ token: "x", pid: 2_147_000_000, heartbeatAt: Date.now() }));
    const first = new SyncLeader(dataDir);
    const second = new SyncLeader(dataDir);
    let secondResult;
    const read = first.readLease.bind(first);
    // The second contender runs between the first one reading the stale lease and replacing it.
    first.readLease = () => {
      const lease = read();
      if (secondResult === undefined) {
        secondResult = null;
        secondResult = second.tryAcquire();
      }
      return lease;
    };
    const firstResult = first.tryAcquire();
    assert.equal([firstResult, secondResult].filter(Boolean).length, 1);
    first.release();
    second.release();
  });
});

test("11: a heartbeat replaces the lease file instead of rewriting it in place", async () => {
  await withDir(async ({ dataDir }) => {
    const leader = new SyncLeader(dataDir);
    assert.equal(leader.tryAcquire(), true);
    const before = statSync(join(dataDir, "background-sync.lock")).ino;
    assert.equal(leader.tryAcquire(), true);
    assert.notEqual(statSync(join(dataDir, "background-sync.lock")).ino, before);
    leader.release();
  });
});

async function callSync(args, { autoSync }) {
  const calls = { collect: [], runNow: [] };
  const target = {
    imapService: {
      async collectEmailsForIndex(input) {
        calls.collect.push(input);
        return { syncedAt: "2026-12-01T12:00:00.000Z", full: false, folders: [], folderStats: [], emails: [], complete: true, remainingFolders: [], failedFolders: [], skippedFolders: [] };
      },
    },
    localIndexService: {
      async getSyncCheckpointMap() { return {}; },
      async recordSnapshot() { return {}; },
      async getStatus() { return {}; },
    },
    backgroundSyncService: {
      getStatus: () => ({ enabled: autoSync }),
      async runNow(reason) { calls.runNow.push(reason); return {}; },
    },
  };
  await handleDiagnosticTool("sync_emails", args, { primaryBundle: target, resolveAccountArg: () => undefined });
  return calls;
}

test("17: sync_emails honours a time budget on its own and syncs even with automatic sync off", async () => {
  const budgeted = await callSync({ timeBudgetSeconds: 5 }, { autoSync: true });
  assert.equal(budgeted.runNow.length, 0);
  assert.ok(budgeted.collect[0].deadlineAt <= Date.now() + 5000);

  const disabled = await callSync({}, { autoSync: false });
  assert.equal(disabled.collect.length, 1);

  const plain = await callSync({}, { autoSync: true });
  assert.deepEqual(plain.runNow, ["manual"], "an explicit call is never declined for lack of leadership");
});

test("17: under a time budget an explicit folder list continues with the least recently synced folder", async () => {
  await withDir(async ({ dataDir }) => {
    const imap = new SimpleIMAPService(createConfig(dataDir));
    const visited = [];
    imap.getFolderStructure = async () => [INBOX, SENT];
    imap.getFolders = async () => [INBOX, SENT];
    imap.collectFolderForIndex = async (folder) => {
      visited.push(folder);
      return { checkpoint: { folder }, emails: [] };
    };
    const result = await imap.collectEmailsForIndex({
      folder: "INBOX,Sent",
      deadlineAt: 0,
      checkpoints: { INBOX: { folder: "INBOX", lastSyncAt: "2026-12-01T12:00:00.000Z" } },
    });
    assert.deepEqual(visited, ["Sent"]);
    assert.deepEqual(result.remainingFolders, ["INBOX"]);
  });
});
