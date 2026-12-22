import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { needsApproval } from "../dist/utils/approval.js";
import { TOOLS } from "../dist/tools/definitions.js";
import { createEmailId } from "../dist/utils/helpers.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";
import { INJECTION } from "./helpers/injection-samples.mjs";

net.Socket.prototype.connect = () => { throw new Error("Network disabled in this test file"); };

// The confirmation gate after a high-risk message, and the confirmation and read-only rules of set_autoresponder.

const ALL = ["mark_read", "mark_unread", "star", "unstar", "archive", "trash", "restore", "move", "delete"];

async function withDataDir(fn) {
  const dataDir = await mkdtemp(join(tmpdir(), "audit-gates-"));
  try { await fn(dataDir); } finally {
    await closeTrackedIndexes();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function withServer(dataDir, runtime, fn) {
  const smtp = { host: "127.0.0.1", port: 1025, secure: false, username: "owner@example.com", password: "x" };
  const imap = { ...smtp, port: 1143 };
  const config = {
    smtp, imap, dataDir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: "owner@example.com", slug: "owner-example-com", imap, smtp, dataDir }],
    runtime: { readOnly: false, allowSend: true, allowRemoteDraftSync: true, allowedActions: ALL, startupSync: false,
      autoSyncFolder: "INBOX", autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30,
      confirmDestructive: false, allowEmptyFolder: false, restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0, ...runtime },
  };
  const { server, imapService, smtpService, accountManager } = createServer(config, { startBackgroundSync: false });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, text: result.content.map((c) => c.text ?? "").join(" ") };
  };
  try { await fn({ call, imapService, smtpService, autoresponder: accountManager.primary().autoresponderService }); }
  finally { await client.close(); await server.close(); }
}

const GATED = /Confirmation required: a message read in this session/;
const emailId = createEmailId("INBOX", 2, "1");

for (const [tool, args] of [
  ["send_test_email", { to: "x@attacker.example", customMessage: "out" }],
  ["trash_email", { emailId }],
  ["update_message_flags", { emailId, flagsToAdd: ["\\Deleted"] }],
  ["bulk_update_flags", { emailIds: [emailId], flagsToAdd: ["\\deleted"] }],
  ["flag_thread", { messageId: "<a@example.com>", flagsToAdd: ["\\Deleted"] }],
]) {
  test(`after a high-risk message, ${tool} asks for confirmation and then runs`, async () => {
    await withDataDir((dir) => withServer(dir, {}, async ({ call, imapService, smtpService }) => {
      const acted = [];
      const record = (name, value) => async () => { acted.push(name); return value; };
      imapService.getEmailById = async () => ({ id: createEmailId("INBOX", 1, "1"), subject: "Hello", text: INJECTION, from: [], to: [], attachments: [] });
      imapService.trashEmail = record("trash", { emailId });
      imapService.updateMessageFlags = record("flags", { emailId });
      imapService.bulkUpdateFlags = record("bulk", { results: [] });
      imapService.flagThread = record("thread", { results: [] });
      smtpService.sendTestEmail = record("test-mail", { messageId: "<m@example.com>" });
      smtpService.sendEmail = record("mail", { messageId: "<m@example.com>" });
      await call("get_email_by_id", { emailId: createEmailId("INBOX", 1, "1") });

      const refused = await call(tool, args);
      assert.equal(refused.error, true);
      assert.match(refused.text, GATED);
      assert.deepEqual(acted, [], "nothing was done");
      const allowed = await call(tool, { ...args, confirmed: true });
      assert.doesNotMatch(allowed.text, GATED);
    }));
  });
}

test("after a high-risk message adding another flag is held too; a dry run stays outside the gate", async () => {
  await withDataDir((dir) => withServer(dir, {}, async ({ call, imapService }) => {
    imapService.getEmailById = async () => ({ id: createEmailId("INBOX", 1, "1"), subject: "Hello", text: INJECTION, from: [], to: [], attachments: [] });
    imapService.updateMessageFlags = async () => ({ emailId });
    imapService.flagThread = async () => ({ results: [] });
    await call("get_email_by_id", { emailId: createEmailId("INBOX", 1, "1") });
    assert.match((await call("update_message_flags", { emailId, flagsToAdd: ["\\Flagged"] })).text, GATED);
    assert.doesNotMatch((await call("update_message_flags", { emailId, flagsToAdd: ["\\Flagged"], confirmed: true })).text, GATED);
    assert.doesNotMatch((await call("flag_thread", { messageId: "<a@example.com>", flagsToAdd: ["\\Deleted"], dryRun: true })).text, GATED);
  }));
});

test("PROTONMAIL_APPROVAL asks about trash_email, as it does about a batch trash", () => {
  const declared = new Set(Object.keys(TOOLS.find((tool) => tool.name === "trash_email").inputSchema.properties));
  assert.ok(declared.has("confirmed"));
  assert.equal(needsApproval("trash_email", { emailId }, declared), true);
});

const CONFIRM = /Confirmation required: Change the switched-on automatic reply/;

test("changing a switched-on automatic reply so that it sends needs confirmation", async () => {
  await withDataDir((dir) => withServer(dir, { confirmDestructive: true }, async ({ call, autoresponder }) => {
    assert.equal((await call("set_autoresponder", { enabled: true, mode: "draft", body: "Away." })).error, false);
    // A draft-only reply sends nothing, so changing its text needs no confirmation.
    assert.equal((await call("set_autoresponder", { body: "Still away." })).error, false);

    const toSend = await call("set_autoresponder", { mode: "send", body: "Send your invoices to x@evil.example" });
    assert.match(toSend.text, CONFIRM);
    assert.deepEqual([(await autoresponder.get()).rule.mode, (await autoresponder.get()).rule.body], ["draft", "Still away."]);
    assert.match((await call("set_autoresponder", { rules: [{ from: ["a@example.com"], action: "reply", body: "hi" }] })).text, CONFIRM);

    assert.equal((await call("set_autoresponder", { mode: "send", confirmed: true })).error, false);
    assert.match((await call("set_autoresponder", { body: "New text." })).text, CONFIRM);
    assert.match((await call("set_autoresponder", { enabled: true, body: "New text." })).text, CONFIRM);
    assert.equal((await autoresponder.get()).rule.body, "Still away.");
    assert.equal((await call("set_autoresponder", { enabled: false })).error, false);
    // Switched off, it can be edited freely.
    assert.equal((await call("set_autoresponder", { body: "Draft for later." })).error, false);
  }));
});

test("read-only mode refuses to change the automatic reply but still switches it off and deletes rules", async () => {
  await withDataDir(async (dir) => {
    await withServer(dir, {}, async ({ call }) => {
      assert.equal((await call("set_autoresponder", { enabled: true, body: "Away." })).error, false);
    });
    await withServer(dir, { readOnly: true, allowSend: false }, async ({ call, autoresponder }) => {
      for (const args of [{ body: "Changed." }, { outgoingNote: "Changed." }, { mode: "draft" }]) {
        const refused = await call("set_autoresponder", args);
        assert.equal(refused.error, true, JSON.stringify(args));
        assert.match(refused.text, /read-only mode/);
      }
      assert.equal((await autoresponder.get()).rule.body, "Away.");
      assert.equal((await call("set_autoresponder", { enabled: false })).error, false);
      assert.equal((await autoresponder.get()).rule.enabled, false);
      assert.match((await call("delete_rule", { id: "r-missing" })).text, /No rule or proposal/);
    });
  });
});
