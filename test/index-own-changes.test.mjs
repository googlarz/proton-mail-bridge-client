// What this server changes on the mailbox shows in the local index right away, without another sync.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountManager } from "../dist/services/account-manager.js";
import { createMessage, makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";

const certificate = makeCertificate();
const needsOpenssl = certificate ? {} : { skip: "openssl is not available to make a test certificate" };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const folder = (uidValidity, uids, options = {}) => ({ uidValidity, messages: uids.map((uid) => createMessage(uid, { body: `${"filler ".repeat(100)}needle${uid}\r\n` })), ...options });

async function start(t, { folders, sync = true, runtime = {}, log = quiet } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "index-own-changes-"));
  const bridge = await startFakeBridge({
    mode: "starttls", certificate,
    folders: folders ?? {
      INBOX: folder(1, [1, 2, 3, 4, 5]),
      Work: folder(7, [101, 102]),
      Trash: folder(9, [201], { specialUse: "\\Trash" }),
    },
  });
  const imap = { host: "127.0.0.1", port: bridge.port, secure: false, username: "owner@example.com", password: "secret" };
  const smtp = { ...imap, port: 9 };
  const config = {
    smtp, imap, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: "owner@example.com", slug: "owner", imap, smtp, dataDir: dir }],
    runtime: { readOnly: false, allowSend: false, allowRemoteDraftSync: false, allowedActions: [], autoSyncFolder: "INBOX", autoSyncLimitPerFolder: 50, indexBodyChars: 5000, opDelayMs: 0, ...runtime },
  };
  const { imapService, localIndexService } = new AccountManager(config, log).primary();
  t.after(async () => {
    await imapService.disconnect().catch(() => {});
    await localIndexService.close();
    await bridge.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const collect = async (input = {}) => imapService.collectEmailsForIndex({ ...input, checkpoints: await localIndexService.getSyncCheckpointMap() });
  const record = (snapshot) => localIndexService.recordSnapshot({ ...snapshot, folderListComplete: true });
  const indexed = async (query) => (await localIndexService.search({ query, limit: 100 })).emails;
  // "INBOX:5 read star", one line per indexed message.
  const state = async () => (await indexed()).map((m) => `${m.folder}:${m.uid}${m.isRead ? " read" : ""}${m.isStarred ? " star" : ""}`).sort();
  const idOf = async (path, uid) => (await indexed()).find((m) => m.folder === path && m.uid === uid).id;
  if (sync) await record(await collect());
  return { dir, bridge, imapService, localIndexService, collect, record, indexed, state, idOf };
}

const ALL = ["INBOX:1", "INBOX:2", "INBOX:3", "INBOX:4", "INBOX:5", "Trash:201", "Work:101", "Work:102"];
const without = (...gone) => ALL.filter((entry) => !gone.includes(entry));

test("flag changes show in the index", needsOpenssl, async (t) => {
  const { imapService, localIndexService, state, idOf } = await start(t);
  await localIndexService.getThreads({});
  await imapService.markEmailRead(await idOf("INBOX", 1));
  await imapService.starEmail(await idOf("Work", 101));
  await imapService.updateMessageFlags(await idOf("INBOX", 2), ["\\Seen", "\\Flagged"], []);
  await imapService.bulkUpdateFlags({ folder: "INBOX", resolvedUids: [3, 4], flagsToAdd: ["\\Seen"] });
  await imapService.flagThread({ messageId: "<m5@fake.bridge>", flagsToAdd: ["\\Flagged"] });
  assert.deepEqual(await state(), ["INBOX:1 read", "INBOX:2 read star", "INBOX:3 read", "INBOX:4 read", "INBOX:5 star", "Trash:201", "Work:101 star", "Work:102"]);
  await imapService.markEmailRead(await idOf("INBOX", 1), false);
  assert.ok((await state()).includes("INBOX:1"));
  const { threads } = await localIndexService.getThreads({ limit: 50 });
  assert.equal(threads.reduce((sum, thread) => sum + thread.unreadCount, 0), 5, "the cached thread map is dropped");
});

test("a flag the server did not take is not written to the index", needsOpenssl, async (t) => {
  const { bridge, imapService, state, idOf } = await start(t);
  bridge.folders.INBOX.messages[0].flags.add = () => {};
  assert.deepEqual((await imapService.markEmailRead(await idOf("INBOX", 1))).notApplied, ["\\Seen"]);
  assert.deepEqual(await state(), ALL);
});

test("a moved message is found under its new id, with its text, and a later sync adds no second copy", needsOpenssl, async (t) => {
  const { imapService, collect, record, indexed, state, idOf } = await start(t);
  await imapService.markEmailRead(await idOf("INBOX", 2));
  const { targetEmailId } = await imapService.moveEmail(await idOf("INBOX", 2), "Work");
  const moved = [...without("INBOX:2"), "Work:103 read"].sort();
  assert.deepEqual(await state(), moved);
  const [hit, ...more] = await indexed("needle2");
  assert.equal(hit.id, targetEmailId);
  assert.equal(more.length, 0);
  assert.equal((await imapService.getEmailById(hit.id)).subject, "Mail 2");
  await record(await collect());
  assert.deepEqual(await state(), moved);
});

test("bulk and thread moves and moves to Trash show in the index", needsOpenssl, async (t) => {
  const { imapService, state } = await start(t);
  const result = await imapService.bulkMove({ folder: "INBOX", resolvedUids: [1, 2, 99], targetFolder: "Work" });
  assert.deepEqual([result.succeeded, result.failed], [2, 1]);
  await imapService.moveThread({ messageId: "<m3@fake.bridge>", destination: "Work" });
  await imapService.bulkDelete({ folder: "INBOX", resolvedUids: [4] });
  await imapService.deleteThread({ messageId: "<m5@fake.bridge>" });
  assert.deepEqual(await state(), ["Trash:201", "Trash:202", "Trash:203", "Work:101", "Work:102", "Work:103", "Work:104", "Work:105"]);
});

test("a message moved to a folder the index does not follow leaves the index", needsOpenssl, async (t) => {
  const { imapService, collect, record, state, idOf } = await start(t, { sync: false });
  await record(await collect({ folder: "INBOX" }));
  await imapService.moveEmail(await idOf("INBOX", 2), "Work");
  assert.deepEqual(await state(), ["INBOX:1", "INBOX:3", "INBOX:4", "INBOX:5"]);
});

test("a message moved to a folder that was recreated since its last sync leaves the index", needsOpenssl, async (t) => {
  const { bridge, imapService, state, idOf } = await start(t);
  bridge.folders.Work = folder(8, [1]);
  await imapService.moveEmail(await idOf("INBOX", 2), "Work");
  assert.deepEqual(await state(), without("INBOX:2"));
});

test("deleted messages leave the index", needsOpenssl, async (t) => {
  const { imapService, state, idOf } = await start(t);
  await imapService.deleteEmail(await idOf("INBOX", 1));
  await imapService.bulkDelete({ folder: "INBOX", resolvedUids: [2, 99], permanent: true });
  await imapService.deleteThread({ messageId: "<m3@fake.bridge>", permanent: true });
  await imapService.emptyFolder("Trash");
  assert.deepEqual(await state(), without("INBOX:1", "INBOX:2", "INBOX:3", "Trash:201"));
});

test("a sync that read the folder before the change does not undo it", needsOpenssl, async (t) => {
  const { imapService, collect, record, state, idOf } = await start(t);
  const ids = Object.fromEntries(await Promise.all([1, 2, 3].map(async (uid) => [uid, await idOf("INBOX", uid)])));
  const older = await collect({ folder: "INBOX", full: true });
  await imapService.markEmailRead(ids[1]);
  await imapService.starEmail(ids[2]);
  const { targetEmailId } = await imapService.moveEmail(ids[2], "Work");
  await imapService.markEmailRead(targetEmailId);
  await imapService.deleteEmail(ids[3]);
  const expected = ["INBOX:1 read", ...without("INBOX:1", "INBOX:2", "INBOX:3"), "Work:103 read star"].sort();
  assert.deepEqual(await state(), expected);
  await record(older);
  assert.deepEqual(await state(), expected);
});

test("a later sync has the last word", needsOpenssl, async (t) => {
  const { bridge, imapService, collect, record, state, idOf } = await start(t);
  await imapService.markEmailRead(await idOf("INBOX", 1));
  await new Promise((resolve) => setTimeout(resolve, 5));
  bridge.folders.INBOX.messages[0].flags.delete("\\Seen"); // another mail client
  await record(await collect({ folder: "INBOX" }));
  assert.deepEqual(await state(), ALL);
});

test("a folder read after the change, in a sync that began before it, has the last word", needsOpenssl, async (t) => {
  const { bridge, imapService, localIndexService, record, state, idOf } = await start(t);
  const id = await idOf("INBOX", 1);
  const onFolderCollected = async ({ folder: path, emails, checkpoint }) => {
    await localIndexService.recordSnapshot({ folders: [], emails, syncedAt: checkpoint.lastSyncAt, folderStats: [checkpoint] });
    if (path !== "Work") return;
    await imapService.markEmailRead(id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    bridge.folders.INBOX.messages[0].flags.delete("\\Seen"); // another mail client
  };
  const snapshot = await imapService.collectEmailsForIndex({ folder: "Work,INBOX", onFolderCollected });
  assert.deepEqual(await state(), ALL);
  await record({ ...snapshot, emails: [], folderStats: [] }); // the folder list alone says nothing about messages
  assert.deepEqual(await state(), ALL);
});

test("a sync that saw the target folder empty does not drop a message moved there since", needsOpenssl, async (t) => {
  const { imapService, collect, record, state, idOf } = await start(t, { folders: { INBOX: folder(1, [1, 2]), Work: folder(7, []) } });
  const older = await collect({ folder: "Work" });
  await imapService.moveEmail(await idOf("INBOX", 2), "Work");
  await record(older);
  assert.deepEqual(await state(), ["INBOX:1", "Work:1"]);
});

test("a change that cannot be applied again leaves the older sync out as well", needsOpenssl, async (t) => {
  const { imapService, localIndexService, collect, record, state, idOf } = await start(t);
  const id = await idOf("INBOX", 1);
  const older = await collect({ folder: "INBOX", full: true });
  await imapService.deleteEmail(id);
  localIndexService.db.exec("CREATE TEMP TRIGGER refuse BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'refused'); END");
  await assert.rejects(record(older), /refused/);
  assert.deepEqual(await state(), without("INBOX:1"));
});

test("a busy index neither times out the action nor holds up other reads", needsOpenssl, async (t) => {
  const { imapService, localIndexService, idOf } = await start(t);
  const [id, other] = [await idOf("INBOX", 1), await idOf("Work", 101)];
  let free;
  localIndexService.snapshotQueue = new Promise((resolve) => { free = resolve; });
  try {
    const marked = imapService.markEmailRead(id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const read = imapService.getEmailById(other).then(() => "read");
    assert.equal(await Promise.race([read, new Promise((resolve) => setTimeout(resolve, 2000, "blocked"))]), "read");
    assert.equal(await Promise.race([marked.then(() => "done"), new Promise((resolve) => setTimeout(resolve, 8000, "blocked"))]), "done");
  } finally {
    free();
  }
});

test("an index that cannot be written does not fail the action", needsOpenssl, async (t) => {
  const warnings = [];
  const { bridge, imapService, localIndexService, idOf } = await start(t, { log: { ...quiet, warn: (message) => warnings.push(message) } });
  const id = await idOf("INBOX", 1);
  const { ensureDb } = localIndexService;
  localIndexService.ensureDb = async () => { throw new Error("database is locked"); };
  t.after(() => { localIndexService.ensureDb = ensureDb; });
  assert.deepEqual((await imapService.markEmailRead(id)).notApplied, []);
  assert.ok(bridge.folders.INBOX.messages[0].flags.has("\\Seen"));
  assert.equal(warnings.length, 1);
});

test("an action does not create an index, and a cleared one stays empty", needsOpenssl, async (t) => {
  const { dir, imapService, localIndexService, collect, record, state } = await start(t, { sync: false });
  await imapService.bulkUpdateFlags({ folder: "INBOX", resolvedUids: [1], flagsToAdd: ["\\Seen"] });
  assert.equal(existsSync(join(dir, "mail-index.sqlite")), false);
  await record(await collect());
  await localIndexService.clear();
  await imapService.bulkMove({ folder: "INBOX", resolvedUids: [1], targetFolder: "Work" });
  assert.deepEqual(await state(), []);
});

test("an action on one account leaves the index of another alone", needsOpenssl, async (t) => {
  const [one, two] = [await start(t), await start(t)];
  await one.imapService.deleteEmail(await one.idOf("INBOX", 1));
  assert.deepEqual(await one.state(), without("INBOX:1"));
  assert.deepEqual(await two.state(), ALL);
});
