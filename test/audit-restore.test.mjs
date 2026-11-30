import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { createEmailId } from "../dist/utils/helpers.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

net.Socket.prototype.connect = () => { throw new Error("Network disabled in this test file"); };

// "restore" takes mail out of Trash, Spam or Archive. It is not a second name for "move", and neither of them may be a
// way into the Archive folder when "archive" is not allowed.

async function withServer(allowedActions, fn) {
  const dataDir = await mkdtemp(join(tmpdir(), "audit-restore-"));
  const smtp = { host: "127.0.0.1", port: 1025, secure: false, username: "owner@example.com", password: "x" };
  const imap = { ...smtp, port: 1143 };
  const config = {
    smtp, imap, dataDir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: "owner@example.com", slug: "owner-example-com", imap, smtp, dataDir }],
    runtime: { readOnly: false, allowSend: true, allowRemoteDraftSync: true, allowedActions, startupSync: false,
      autoSyncFolder: "INBOX", autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30,
      confirmDestructive: false, allowEmptyFolder: false, restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0 },
  };
  const { server, imapService, localIndexService } = createServer(config, { startBackgroundSync: false });
  const moved = [];
  imapService.getFolderStructure = async () => [
    { path: "INBOX", specialUse: "\\Inbox" }, { path: "Papierkorb", specialUse: "\\Trash" }, { path: "Spamowe", specialUse: "\\Junk" },
    { path: "Archiv", specialUse: "\\Archive" }, { path: "Sent", specialUse: "\\Sent" }, { path: "Folders/Hidden" },
  ];
  imapService.moveEmail = async (id, target) => { moved.push(target); return { emailId: id, sourceEmailId: id, fromFolder: "x", targetFolder: target, uid: 1 }; };
  imapService.getFolderStats = async () => { throw new Error("no bridge"); };
  localIndexService.getFreshness = async () => ({ storedMessageCount: 1, isStale: false });
  localIndexService.getSyncCheckpointMap = async () => ({ INBOX: { folder: "INBOX", uidNext: 2, total: 1 } });
  localIndexService.getThreadById = async () => ({ id: "t", subject: "s", messageCount: 1, participants: [], messages: [{ primaryEmailId: id("INBOX"), isRead: true, from: [] }] });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, text: result.content.map((c) => c.text ?? "").join(" ") };
  };
  try { await fn({ call, moved, imapService }); } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const id = (folder) => createEmailId(folder, 1, "1");
const MOVE = /Mailbox action move is disabled/;
const ARCHIVE = /Mailbox action archive is disabled/;

test("with only restore allowed, mail comes back out of Trash, Spam and Archive", async () => {
  await withServer(["restore"], async ({ call, moved }) => {
    for (const folder of ["Trash", "Papierkorb", "Spam", "Spamowe", "Archive", "Archiv"]) {
      const result = await call("restore_email", { emailId: id(folder) });
      assert.equal(result.error, false, `${folder}: ${result.text}`);
    }
    assert.equal(moved.length, 6);
  });
});

for (const [tool, args] of [
  ["restore_email", { emailId: id("INBOX"), targetFolder: "Folders/Hidden" }],
  ["restore_email", { emailId: id("Sent") }],
  ["restore_email", { emailId: id("Folders/Trash"), targetFolder: "INBOX" }],
  ["batch_email_action", { emailIds: [id("Trash"), id("INBOX")], action: "restore", targetFolder: "Folders/Hidden" }],
  ["apply_thread_action", { threadId: "t", action: "restore", targetFolder: "Folders/Hidden" }],
]) {
  test(`${tool} from ${JSON.stringify(args.emailIds ?? args.emailId ?? "a thread in INBOX")} needs the move action`, async () => {
    await withServer(["restore"], async ({ call, moved }) => {
      const result = await call(tool, args);
      assert.equal(result.error, true);
      assert.match(result.text, MOVE);
      assert.deepEqual(moved, []);
    });
    await withServer(["restore", "move"], async ({ call, moved }) => {
      const result = await call(tool, args);
      assert.equal(result.error, false, result.text);
      assert.ok(moved.length > 0);
    });
  });
}

for (const [tool, args] of [
  ["move_email", { emailId: id("INBOX"), targetFolder: "Archive" }],
  ["move_email", { emailId: id("INBOX"), targetFolder: " /archiv/ " }],
  ["bulk_move", { emailIds: [id("INBOX")], targetFolder: "Archiv" }],
  ["move_thread", { messageId: "<a@example.com>", destination: "Archive" }],
  ["batch_email_action", { emailIds: [id("INBOX")], action: "move", targetFolder: "Archiv" }],
  ["restore_email", { emailId: id("Trash"), targetFolder: "Archive" }],
]) {
  test(`${tool} to ${JSON.stringify(args.targetFolder ?? args.destination)} needs the archive action`, async () => {
    await withServer(["move", "restore"], async ({ call, moved }) => {
      const result = await call(tool, args);
      assert.equal(result.error, true);
      assert.match(result.text, ARCHIVE);
      assert.deepEqual(moved, []);
    });
  });
}

test("with archive allowed too, moving to the Archive folder goes through", async () => {
  await withServer(["move", "archive"], async ({ call, moved }) => {
    assert.equal((await call("move_email", { emailId: id("INBOX"), targetFolder: "Archive" })).error, false);
    assert.deepEqual(moved, ["Archive"]);
  });
});

test("an unreadable folder list refuses what it cannot judge", async () => {
  await withServer(["move"], async ({ call, moved, imapService }) => {
    imapService.getFolderStructure = async () => { throw new Error("no bridge"); };
    imapService.isTrashFolder = async () => false;
    const result = await call("move_email", { emailId: id("INBOX"), targetFolder: "Folders/Hidden" });
    assert.match(result.text, /Cannot tell whether Folders\/Hidden is the Archive folder/);
    assert.deepEqual(moved, []);
  });
  await withServer(["restore"], async ({ call, moved, imapService }) => {
    imapService.getFolderStructure = async () => { throw new Error("no bridge"); };
    assert.match((await call("restore_email", { emailId: id("Papierkorb") })).text, MOVE);
    assert.deepEqual(moved, []);
  });
});
