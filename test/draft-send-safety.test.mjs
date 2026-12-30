import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

const ALICE = "owner@example.com";
const WORK = "work@example.com";

async function withServer(fn) {
  const dir = await mkdtemp(join(tmpdir(), "draft-send-safety-"));
  const conn = (username) => ({ host: "127.0.0.1", port: 9, secure: false, username, password: "x" });
  const account = (address, slug, dataDir) => ({ address, slug, imap: conn(address), smtp: conn(address), dataDir });
  const config = {
    smtp: conn(ALICE), imap: conn(ALICE), dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [account(ALICE, "owner-example-com", dir), account(WORK, "work-example-com", join(dir, "work"))],
    runtime: {
      readOnly: false, allowSend: true, allowRemoteDraftSync: true, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX",
      autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false,
      allowEmptyFolder: false, restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0,
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const sent = [];
  const remoteDeleted = [];
  for (const bundle of accountManager.all()) {
    bundle.smtpService.sendEmail = async (payload) => { sent.push(payload); return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250" }; };
    bundle.imapService.upsertRemoteDraft = async () => ({ folder: "Drafts", uid: 7, emailId: "Drafts::7::1::d" });
    bundle.imapService.deleteRemoteDraft = async (id) => { remoteDeleted.push(id); };
    bundle.imapService.findMessageByMessageId = async () => undefined;
  }
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const ok = async (name, args) => {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const refused = async (name, args, pattern) => {
    let text;
    try {
      const result = await call(name, args);
      assert.ok(result.isError, `${name} was not refused: ${result.content[0].text}`);
      text = result.content[0].text;
    } catch (error) {
      if (error.code === "ERR_ASSERTION") throw error;
      text = error.message;
    }
    assert.match(text, pattern);
  };
  const primary = accountManager.primary();
  const work = accountManager.byAddress(WORK);
  const newDraft = (extra = {}) => ok("create_draft", { to: "ann@example.com", subject: "A", body: "version A", syncToRemote: false, ...extra });
  const soon = () => new Date(Date.now() + 250).toISOString();
  const due = () => new Promise((resolve) => setTimeout(resolve, 350));
  try {
    await fn({ ok, refused, call, listTools: async () => (await client.listTools()).tools, newDraft, sent, remoteDeleted, primary, work, soon, due });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("delete_draft removes the local copy only, unless the Proton copy is asked for too", () => withServer(async ({ ok, newDraft, remoteDeleted, primary }) => {
  const kept = await newDraft({ syncToRemote: true });
  const local = await ok("delete_draft", { draftId: kept.id });
  assert.equal(local.removed, true);
  assert.deepEqual(remoteDeleted, []);
  assert.equal(local.remoteDelete.skipped, true);
  assert.match(local.remoteDelete.message, /Drafts::7::1::d/);

  const both = await newDraft({ syncToRemote: true });
  const result = await ok("delete_draft", { draftId: both.id, deleteRemote: true });
  assert.deepEqual(remoteDeleted, ["Drafts::7::1::d"]);
  assert.equal(result.remoteDelete.ok, true);
  assert.equal((await primary.draftStore.listDrafts(true)).length, 0);
}));

test("an edit saved while delete_draft is running is never thrown away", () => withServer(async ({ ok, newDraft, primary }) => {
  const draft = await newDraft({ syncToRemote: true });
  let editSaved = false;
  primary.imapService.deleteRemoteDraft = async () => {
    editSaved = await primary.draftStore.updateDraft(draft.id, { subject: "B" }).then(() => true, () => false);
  };
  await ok("delete_draft", { draftId: draft.id, deleteRemote: true });
  const left = await primary.draftStore.listDrafts(true);
  assert.ok(!editSaved || left.some((item) => item.subject === "B"), "a saved edit was deleted");
}));

test("deleteDraft refuses a revision other than the one it was given", () => withServer(async ({ newDraft, primary }) => {
  const draft = await newDraft();
  const approved = await primary.draftStore.getDraft(draft.id);
  await primary.draftStore.updateDraft(draft.id, { subject: "B" });
  await assert.rejects(primary.draftStore.deleteDraft(draft.id, approved), /changed/);
  assert.equal((await primary.draftStore.getDraft(draft.id)).subject, "B");
}));

for (const [label, details] of [
  ["a reset during DATA", { code: "ECONNRESET", command: "DATA" }],
  ["a closed connection", { message: "Connection closed unexpectedly" }],
]) {
  test(`a scheduled send that ends in ${label} keeps the draft locked and is never retried`, () => withServer(async ({ ok, refused, newDraft, sent, primary, soon, due }) => {
    primary.smtpService.sendEmail = async (payload) => {
      sent.push(payload);
      throw Object.assign(new Error(details.message ?? "read failed"), details);
    };
    const draft = await newDraft();
    const queued = await ok("schedule_draft", { draftId: draft.id, sendAt: soon() });
    await due();
    await primary.deliveryQueueService.checkDue();
    await primary.deliveryQueueService.checkDue();
    assert.equal(sent.length, 1);
    const record = await primary.deliveryQueueService.get(queued.id);
    assert.equal(record.status, "failed");
    assert.equal(record.outcomeUnknown, true);
    assert.match(record.failureReason, /outcome is unknown/);
    assert.equal((await primary.draftStore.getDraft(draft.id)).status, "sending");
    await refused("send_draft", { draftId: draft.id }, /sending/);
    assert.equal(sent.length, 1);
  }));
}

test("a scheduled send the server rejected gives the draft back", () => withServer(async ({ ok, newDraft, primary, soon, due }) => {
  primary.smtpService.sendEmail = async () => { throw Object.assign(new Error("550 rejected"), { responseCode: 550, command: "DATA" }); };
  const draft = await newDraft();
  const queued = await ok("schedule_draft", { draftId: draft.id, sendAt: soon() });
  await due();
  await primary.deliveryQueueService.checkDue();
  assert.equal((await primary.deliveryQueueService.get(queued.id)).outcomeUnknown, undefined);
  assert.equal((await primary.draftStore.getDraft(draft.id)).status, "draft");
}));

test("a draft edited after scheduling stays unsent when the old snapshot goes out", () => withServer(async ({ ok, newDraft, sent, primary, soon, due }) => {
  const draft = await newDraft();
  const queued = await ok("schedule_draft", { draftId: draft.id, sendAt: soon() });
  await ok("update_draft", { draftId: draft.id, to: "bob@example.com", subject: "B", body: "version B", syncToRemote: false });
  await due();
  await primary.deliveryQueueService.checkDue();
  assert.deepEqual(sent.map((mail) => [mail.to, mail.subject]), [[["ann@example.com"], "A"]]);
  assert.equal((await primary.deliveryQueueService.get(queued.id)).status, "sent");
  const after = await primary.draftStore.getDraft(draft.id);
  assert.equal(after.status, "draft");
  assert.equal(after.subject, "B");
}));

test("an unedited scheduled draft is still marked sent", () => withServer(async ({ ok, newDraft, primary, soon, due }) => {
  const draft = await newDraft({ cc: "cc@example.com" });
  await ok("schedule_draft", { draftId: draft.id, sendAt: soon() });
  await due();
  await primary.deliveryQueueService.checkDue();
  assert.equal((await primary.draftStore.getDraft(draft.id)).status, "sent");
}));

test("send_draft refuses a draft scheduled in another account's queue, also after from changed again", () => withServer(async ({ ok, refused, newDraft, sent, work }) => {
  const draft = await newDraft();
  await ok("update_draft", { draftId: draft.id, from: WORK, syncToRemote: false });
  const sendAt = new Date(Date.now() + 3_600_000).toISOString();
  await ok("schedule_draft", { draftId: draft.id, sendAt });
  assert.equal((await work.deliveryQueueService.list()).length, 1);
  await refused("send_draft", { draftId: draft.id }, /pending scheduled send/);
  await ok("update_draft", { draftId: draft.id, from: ALICE, syncToRemote: false });
  await refused("send_draft", { draftId: draft.id }, /pending scheduled send/);
  await refused("schedule_draft", { draftId: draft.id, sendAt }, /pending scheduled send/);
  assert.equal(sent.length, 0);
}));

test("send_draft and schedule_draft racing on one draft do not both go through", () => withServer(async ({ call, newDraft, sent, primary, work }) => {
  for (let round = 0; round < 5; round += 1) {
    const draft = await newDraft();
    const before = sent.length;
    const [scheduled, direct] = await Promise.all([
      call("schedule_draft", { draftId: draft.id, sendAt: new Date(Date.now() + 3_600_000).toISOString() }),
      call("send_draft", { draftId: draft.id }),
    ].map((promise) => promise.then((result) => !result.isError, () => false)));
    assert.ok(!(scheduled && direct), "both send_draft and schedule_draft succeeded");
    assert.equal(sent.length - before, direct ? 1 : 0);
  }
  assert.equal((await work.deliveryQueueService.list()).length, 0);
  assert.ok((await primary.deliveryQueueService.list()).every((record) => record.status === "pending"));
}));

test("a scheduled send whose connection was refused gives the draft back", () => withServer(async ({ ok, newDraft, primary, soon, due }) => {
  primary.smtpService.sendEmail = async () => {
    throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ESOCKET", command: "CONN", syscall: "connect" });
  };
  const draft = await newDraft();
  const queued = await ok("schedule_draft", { draftId: draft.id, sendAt: soon() });
  await due();
  await primary.deliveryQueueService.checkDue();
  assert.equal((await primary.deliveryQueueService.get(queued.id)).outcomeUnknown, undefined);
  assert.equal((await primary.draftStore.getDraft(draft.id)).status, "draft");
}));

test("the draft tools take any alias as from and say so", () => withServer(async ({ newDraft, listTools }) => {
  assert.equal((await newDraft({ from: "alias@proton.example" })).from, "alias@proton.example");
  const createDraft = (await listTools()).find((tool) => tool.name === "create_draft");
  assert.doesNotMatch(createDraft.description, /must be the address of a configured account/i);
  assert.match(createDraft.inputSchema.properties.from.description, /alias or additional address/);
}));
