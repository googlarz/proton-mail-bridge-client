import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";
import { isGatedAction } from "../dist/utils/mail-security.js";
import { requiredActions } from "../dist/tools/rules-runner.js";

net.Socket.prototype.connect = () => { throw new Error("Network disabled in this test file"); };

// Moving a message into the Trash folder is trashing it. A list of allowed actions that leaves out "trash" must
// stop every tool that can move there, not only trash_email.


async function withServer(allowedActions, fn) {
  const dataDir = await mkdtemp(join(tmpdir(), "move-trash-"));
  const smtp = { host: "127.0.0.1", port: 1025, secure: false, username: "owner@example.com", password: "x" };
  const imap = { host: "127.0.0.1", port: 1143, secure: false, username: "owner@example.com", password: "x" };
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
    { path: "INBOX", specialUse: "\\Inbox" }, { path: "Papierkorb", specialUse: "\\Trash" }, { path: "Archive", specialUse: "\\Archive" }, { path: "Folders/Trash" },
  ];
  imapService.moveEmail = async (id, target) => { moved.push(target); return { emailId: id, sourceEmailId: id, fromFolder: "INBOX", targetFolder: target, uid: 1 }; };
  localIndexService.getThreadById = async () => ({ id: "t", messages: [], messageCount: 0 });
  imapService.getFolderStats = async () => { throw new Error("no bridge"); };
  localIndexService.getFreshness = async () => ({ storedMessageCount: 1, isStale: false });
  localIndexService.getSyncCheckpointMap = async () => ({ INBOX: { folder: "INBOX", uidNext: 2, total: 1 } });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try { await fn(client, moved, imapService); } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const POLICY = /Mailbox action trash is disabled/;
const run = async (client, name, args) => {
  try {
    const r = await client.callTool({ name, arguments: args });
    return { error: r.isError === true, text: r.content.map((c) => c.text ?? "").join(" ") };
  } catch (error) {
    return { error: true, text: String(error?.message ?? error) };
  }
};

for (const [tool, args] of [
  ["move_email", { emailId: "INBOX::1", targetFolder: "Trash" }],
  ["move_email", { emailId: "INBOX::1", targetFolder: " trash/ " }],
  ["move_email", { emailId: "INBOX::1", targetFolder: "Papierkorb" }],
  ["bulk_move", { emailIds: ["INBOX::1"], targetFolder: "Trash" }],
  ["move_thread", { messageId: "<a@example.com>", destination: "Trash" }],
  ["batch_email_action", { emailIds: ["INBOX::1"], action: "move", targetFolder: "Trash" }],
  ["apply_thread_action", { threadId: "t", action: "move", targetFolder: "Papierkorb" }],
  ["move_email", { emailId: "INBOX::1", targetFolder: "/Trash" }],
  ["move_email", { emailId: "INBOX::1", targetFolder: "INBOX.Trash" }],
]) {
  test(`${tool} to ${JSON.stringify(args.targetFolder ?? args.destination)} is refused when only move is allowed`, async () => {
    await withServer(["move"], async (client, moved) => {
      const result = await run(client, tool, args);
      assert.equal(result.error, true);
      assert.match(result.text, POLICY);
      assert.deepEqual(moved, [], "nothing was moved");
    });
  });
}

test("moving to an ordinary folder, including one that is only named Trash, still works with move allowed", async () => {
  await withServer(["move"], async (client, moved) => {
    for (const target of ["Folders/Trash", "Folders/Receipts"]) {
      const result = await run(client, "move_email", { emailId: "INBOX::1", targetFolder: target });
      assert.equal(result.error, false, `${target}: ${result.text}`);
    }
    assert.deepEqual(moved, ["Folders/Trash", "Folders/Receipts"]);
  });
});

test("with trash allowed as well, moving to the Trash folder goes through", async () => {
  await withServer(["move", "trash"], async (client, moved) => {
    const result = await run(client, "move_email", { emailId: "INBOX::1", targetFolder: "Trash" });
    assert.equal(result.error, false, result.text);
    assert.deepEqual(moved, ["Trash"]);
  });
});

// restore takes a destination too, and a destination of Trash is trashing, not restoring.
for (const [tool, args] of [
  ["restore_email", { emailId: "Trash::1", targetFolder: "Trash" }],
  ["restore_email", { emailId: "Trash::1", targetFolder: "/trash/" }],
  ["batch_email_action", { emailIds: ["Trash::1"], action: "restore", targetFolder: "Papierkorb" }],
  ["apply_thread_action", { threadId: "t", action: "restore", targetFolder: "Trash" }],
]) {
  test(`${tool} (restore) to ${JSON.stringify(args.targetFolder)} is refused when only restore is allowed`, async () => {
    await withServer(["restore"], async (client) => {
      const result = await run(client, tool, args);
      assert.equal(result.error, true);
      assert.match(result.text, POLICY);
    });
  });
}

test("restoring to an ordinary destination still works with only restore allowed", async () => {
  await withServer(["restore"], async (client) => {
    const result = await run(client, "restore_email", { emailId: "Trash::1", targetFolder: "Folders/Receipts" });
    assert.doesNotMatch(result.text, POLICY);
  });
});

// Proton can empty Spam by itself, so every way of moving there is held to what moving into Trash is.
const SPAM_MOVES = [
  ["move_email", { emailId: "INBOX::1", targetFolder: "Spam" }],
  ["move_email", { emailId: "INBOX::1", targetFolder: " junk/ " }],
  ["bulk_move", { emailIds: ["INBOX::1"], targetFolder: "Spam" }],
  ["move_thread", { messageId: "<a@example.com>", destination: "Spam" }],
  ["batch_email_action", { emailIds: ["INBOX::1"], action: "move", targetFolder: "Spam" }],
  ["apply_thread_action", { threadId: "t", action: "move", targetFolder: "Spam" }],
  ["restore_email", { emailId: "Trash::1", targetFolder: "Spam" }],
];

for (const [tool, args] of SPAM_MOVES) {
  test(`${tool} to ${JSON.stringify(args.targetFolder ?? args.destination)} needs trash and passes the gate a move into Trash passes`, async () => {
    await withServer(["move", "restore"], async (client, moved) => {
      const result = await run(client, tool, args);
      assert.equal(result.error, true);
      assert.match(result.text, POLICY);
      assert.deepEqual(moved, [], "nothing was moved");
    });
    assert.equal(isGatedAction(tool, args, new Set(Object.keys(args))), true);
  });
}

test("a rule that moves mail to Spam needs trash as well as move", () => {
  const change = (target) => ({ email: { isRead: true }, label: [], forwardTo: [], markRead: false, disposition: { kind: "move", target } });
  assert.deepEqual(requiredActions([change("Spam")]), ["move", "trash"]);
  assert.deepEqual(requiredActions([change("Folders/Spam")]), ["move"]);
});

test("isTrashFolder reads the folder the server marks as Trash, in any spelling", async () => {
  await withServer(["move", "trash"], async (_client, _moved, imapService) => {
    for (const name of ["Trash", " TRASH ", "/Trash/", "inbox.trash", "Papierkorb", "/papierkorb"]) {
      assert.equal(await imapService.isTrashFolder(name), true, name);
    }
    for (const name of ["Folders/Trash", "Archive", "INBOX", "Trash2", ""]) {
      assert.equal(await imapService.isTrashFolder(name), false, JSON.stringify(name));
    }
  });
});

// When the folder list cannot be read, it is not known whether the destination is the Trash folder. With "trash"
// not allowed that must not let the move through.
test("an unreadable folder list refuses a move when trash is not allowed, and allows it when it is", async () => {
  await withServer(["move"], async (client, moved, imapService) => {
    imapService.getFolderStructure = async () => { throw new Error("no bridge"); };
    const refused = await run(client, "move_email", { emailId: "INBOX::1", targetFolder: "Folders/Receipts" });
    assert.equal(refused.error, true);
    assert.match(refused.text, /Cannot tell whether Folders\/Receipts is the Trash folder/);
    assert.deepEqual(moved, []);
    assert.equal(await imapService.isTrashFolder("Folders/Receipts"), undefined);
    assert.equal(await imapService.isTrashFolder("Trash"), true, "the standard name needs no folder list");
  });
  await withServer(["move", "trash", "archive"], async (client, moved, imapService) => {
    imapService.getFolderStructure = async () => { throw new Error("no bridge"); };
    const result = await run(client, "move_email", { emailId: "INBOX::1", targetFolder: "Folders/Receipts" });
    assert.equal(result.error, false, result.text);
    assert.deepEqual(moved, ["Folders/Receipts"]);
  });
});
