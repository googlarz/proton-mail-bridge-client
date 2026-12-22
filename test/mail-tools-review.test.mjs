import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleParser } from "mailparser";
import { DraftStoreService } from "../dist/services/draft-store-service.js";
import { SMTPService } from "../dist/services/smtp-service.js";
import { createEmailId } from "../dist/utils/helpers.js";
import { needsApproval } from "../dist/utils/approval.js";
import { createToolContext } from "../dist/tools/context.js";
import { getReplyRecipients } from "../dist/tools/compose.js";
import { syncDraftToRemote } from "../dist/tools/actions.js";
import { handleMessageActionTool } from "../dist/tools/message-actions.js";
import { handleDraftTool } from "../dist/tools/drafts.js";
import { handleReadingTool } from "../dist/tools/reading.js";
import { handleTriageTool } from "../dist/tools/triage.js";
import { handleDiagnosticTool } from "../dist/tools/diagnostics.js";
import { handleSendingTool } from "../dist/tools/sending.js";
import { handleAttachmentTool } from "../dist/tools/attachments.js";

const emailId = createEmailId("INBOX", 7, "1");
const workId = "work::" + emailId;
const me = "me@example.org";
const message = { id: emailId, primaryEmailId: emailId, folder: "INBOX", from: [{ address: "alice@example.org" }], to: [{ address: me }], cc: [], replyTo: [], subject: "hello", attachments: [], labels: [], normalizedLabels: [], locations: [], references: [], text: "original" };
const data = result => JSON.parse(result.content[0].text);

function context() {
  function account(slug, address) {
    const conn = { username: address, host: "localhost", password: "x", port: 9 };
    const config = { smtp: conn, imap: conn, runtime: { allowSend: true, allowedActions: ["mark_read", "move", "trash"], sendDelaySeconds: 0 } };
    const logs = [];
    return {
      config, account: { slug, address }, logs,
      auditService: { record: async entry => logs.push(entry), list: async n => logs.slice(-n), verify: async () => ({ ok: slug !== "work" }) },
      eventLog: { emit() {} },
      smtpService: { verifyConnection: async () => true },
      imapService: {
        withTimeout: work => typeof work === "function" ? work() : work, getEmailById: async () => message,
        markEmailRead: async id => ({ emailId: id }), updateMessageLabels: async id => ({ emailId: id }),
        ping: async () => true, isConnected: () => true, getIdleStatus: () => ({}),
      },
      localIndexService: {
        getFreshness: async () => ({ storedMessageCount: 2 }),
        getThreadById: async () => ({ id: "t", messageIds: [emailId, "sent"], messages: [message, { ...message, folder: "Sent", primaryEmailId: "sent" }] }),
      },
      deliveryQueueService: { list: async () => [] },
    };
  }
  const main = account("main", me);
  const work = account("work", "work@example.org");
  const ctx = createToolContext(main.config, { primary: () => main, all: () => [main, work], additionalSlugs: () => ["work"], bySlugOrPrimary: slug => slug ? work : main });
  ctx.delegation.claim = async () => {};
  return { ctx, main, work };
}

async function draftFixture(t) {
  const { ctx, main } = context();
  const dataDir = await mkdtemp(join(tmpdir(), "draft-review-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = new DraftStoreService({ ...main.config, dataDir });
  main.draftStore = store;
  const draft = await store.createDraft({ to: [me], body: "v1", subject: "test" });
  main.smtpService.sendEmail = async () => ({ accepted: [me], rejected: [], messageId: "<sent@example.org>" });
  return { ctx, main, store, draft, send: () => handleDraftTool("send_draft", { draftId: draft.id, confirmed: true }, ctx) };
}

test("H1 an edit between validation and claim stays editable and unsent", async t => {
  const { ctx, store, draft, send, main } = await draftFixture(t);
  let sent = false;
  main.smtpService.sendEmail = async () => { sent = true; return {}; };
  ctx.delegation.claim = () => store.updateDraft(draft.id, { body: "v2" });
  await assert.rejects(send(), /changed/i);
  assert.equal(sent, false);
  assert.equal((await store.getDraft(draft.id)).status, "draft");
});

test("M5 SMTP acceptance survives a failed local finalization", async t => {
  const { store, send, draft } = await draftFixture(t);
  store.markSent = async () => { throw new Error("ENOSPC"); };
  const result = data(await send());
  assert.equal(result.status, "accepted_finalization_failed");
  assert.equal(result.messageId, "<sent@example.org>");
  assert.deepEqual(result.accepted, [me]);
  assert.match(result.recovery, /do not resend/i);
  assert.equal((await store.getDraft(draft.id)).status, "sending");
});

test("M4 queued sync cannot upload a deleted draft", async t => {
  const { store, draft, ctx } = await draftFixture(t);
  let uploads = 0;
  let locks = 0;
  const lock = store.withDraftSyncLock.bind(store);
  store.withDraftSyncLock = (...args) => { locks++; return lock(...args); };
  await handleDraftTool("delete_draft", { draftId: draft.id, confirmed: true }, ctx);
  await assert.rejects(syncDraftToRemote(store, { buildRawMessage: async () => Buffer.alloc(0) }, { upsertRemoteDraft: async () => { uploads++; } }, draft), /not found/i);
  assert.equal(uploads, 0);
  assert.equal(locks, 2);
});

test("H2 incoming self Reply-To never redirects a reply to another To", () => {
  const detail = { ...message, replyTo: [{ address: me }], to: [...message.to, { address: "bob@example.org" }] };
  assert.deepEqual(getReplyRecipients(detail, me, false), { to: [me], cc: [] });
});

test("H3 secondary thread and action ids round trip, including citations", async () => {
  const { ctx, work } = context();
  const thread = await handleReadingTool("get_thread_by_id", { threadId: "work::t" }, ctx);
  assert.equal(ctx.resolveAccountForEmailId(data(thread).messages[0].primaryEmailId).bundle, work);
  assert.ok(thread.content.some(link => decodeURIComponent(link.uri ?? "").includes(workId)));
  const batch = await handleMessageActionTool("batch_email_action", { emailIds: [emailId, workId], action: "mark_read" }, ctx);
  assert.deepEqual(data(batch).results.map(r => r.result.emailId), [emailId, workId]);
  assert.ok(batch.content.some(link => link.name === workId));
  const labels = await handleMessageActionTool("update_message_labels", { emailId: workId, labelsToAdd: ["Blue"] }, ctx);
  assert.equal(data(labels).emailId, workId);
});

test("L2 a filtered thread only lists included message ids", async () => {
  const { ctx } = context();
  const result = data(await handleReadingTool("get_thread_by_id", { threadId: "t", folders: ["INBOX"] }, ctx));
  assert.deepEqual(result.messageIds, [emailId]);
});

test("M10 stop at the first error in caller order across accounts", async () => {
  const { ctx, main, work } = context();
  const calls = [];
  main.imapService.markEmailRead = async id => { calls.push(id); return { emailId: id }; };
  work.imapService.markEmailRead = async () => { calls.push(workId); throw new Error("offline"); };
  const last = createEmailId("INBOX", 8, "1");
  const result = data(await handleMessageActionTool("batch_email_action", { emailIds: [emailId, workId, last], action: "mark_read", continueOnError: false }, ctx));
  assert.deepEqual(calls, [emailId, workId]);
  assert.deepEqual(result.notAttempted, [last]);
});

test("restore to Trash requires approval even in batch and thread actions", () => {
  for (const name of ["batch_email_action", "apply_thread_action"]) {
    const args = { action: "restore", targetFolder: "Trash" };
    assert.equal(needsApproval(name, args, new Set(["dryRun"])), true);
    assert.equal(needsApproval(name, { ...args, dryRun: true }, new Set(["dryRun"])), false);
  }
});

function planFixture(action, target) {
  const { ctx, main } = context();
  const plan = { status: "open", items: [{ n: 1, action, emailId, target, wasRead: false, hadLabel: false }] };
  main.triagePlanService = {
    get: async () => plan, beginApply: async () => {},
    markApplied: async (_, items) => { plan.applied = items; },
    markUndone: async (_, items) => ({ status: items[0].undone ? "undone" : "applied" }),
  };
  return { plan, imap: main.imapService, run: async (name = "approve_plan") => data(await handleTriageTool(name, { planId: "p" }, ctx)) };
}

test("plan moves enforce the destination role at execution", async () => {
  const { imap, run } = planFixture("move", "Saved");
  imap.isArchiveFolder = async () => true;
  imap.isTrashFolder = async () => false;
  let moved = false;
  imap.moveEmail = async () => { moved = true; return {}; };
  assert.equal((await run()).failed.length, 1);
  assert.equal(moved, false);
});

test("M2 failed label apply and undo are not counted", async () => {
  const { imap, run, plan } = planFixture("label", "Blue");
  imap.updateMessageLabels = async () => ({ added: [], removed: [], notFound: ["Labels/Blue"] });
  assert.equal((await run()).applied, 0);
  assert.equal(plan.applied[0].undo, undefined);
  plan.applied = [{ n: 1, ok: true, undo: { kind: "unlabel", emailId, label: "Blue" } }];
  assert.equal((await run("undo_plan")).undone, 0);
});

test("M3 undo excludes independent changes after planning", async () => {
  for (const action of ["mark_read", "label"]) {
    const { imap, run, plan } = planFixture(action, "Blue");
    imap.getEmailById = async () => ({ isRead: true, labels: ["Labels/Blue"] });
    await run();
    assert.equal(plan.applied[0].undo, undefined);
  }
});

test("M11 audit offsets count from newest while each page stays chronological", async () => {
  const { main, ctx } = context();
  for (let i = 1; i <= 6; i++) main.logs.push({ timestamp: String(i) });
  const result = data(await handleDiagnosticTool("get_audit_logs", { limit: 2, offset: 2 }, ctx));
  assert.deepEqual(result.map(r => r.timestamp), ["3", "4"]);
});

test("M12 secondary writes use their own audit chain and diagnostics include both", async () => {
  const { work, ctx } = context();
  await handleMessageActionTool("update_message_labels", { emailId: workId, labelsToAdd: ["Blue"] }, ctx);
  assert.equal(work.logs.length, 1);
  assert.equal(data(await handleDiagnosticTool("get_audit_logs", {}, ctx))[0].account, "work");
  const verified = data(await handleDiagnosticTool("verify_audit_log", {}, ctx));
  assert.equal(verified.ok, false);
  assert.equal(verified.accounts.length, 2);
});

test("L3 connection diagnostics check each configured account", async () => {
  const { work, ctx } = context();
  work.imapService.ping = async () => { throw new Error("offline"); };
  const status = data(await handleDiagnosticTool("get_connection_status", {}, ctx));
  assert.deepEqual(status.accounts.map(a => a.connection.imap.ok), [true, false]);
});

test("L1 inline limit counts decoded bytes without padding", async () => {
  const { main, ctx } = context();
  const base64 = Buffer.alloc(40960).toString("base64");
  main.imapService.getAttachmentContent = async () => ({ emailId, attachment: { id: "a" }, base64 });
  assert.equal(data(await handleAttachmentTool("get_attachment_content", { emailId, attachmentId: "a", includeBase64: true }, ctx)).base64, base64);
});

test("H6 forwarding an unknown MIME part fails explicitly", async () => {
  const { ctx } = context();
  await assert.rejects(handleSendingTool("forward_email", { emailId, to: me, dryRun: true, attachmentParts: ["9"] }, ctx), /part.*9/i);
});

test("M13 replies and forwards include the active outgoing note exactly once unless opted out", async () => {
  const { main, ctx } = context();
  const smtp = new SMTPService(main.config);
  smtp.setOutgoingNoteProvider(() => "Away until Monday");
  let text;
  main.smtpService.sendEmail = async input => {
    text = (await simpleParser(await smtp.buildRawMessage(input))).text;
    return { accepted: [me], rejected: [] };
  };
  for (const name of ["reply_to_email", "reply_all_email", "forward_email"]) {
    for (const appendSignature of [true, false]) {
      await handleSendingTool(name, { emailId, body: "reply", to: me, confirmed: true, appendSignature }, ctx);
      assert.equal(text.split("Away until Monday").length, appendSignature ? 2 : 1);
    }
  }
});

test("M7 failed removals stay in the undo journal for retry", async () => {
  const { main } = context();
  main.imapService.updateMessageLabels = async () => ({ removed: [], notFound: [], failedLabels: ["Labels/Blue"] });
  main.undoJournalService = {
    beginUndo: async () => ({ items: [{ ok: true, emailId, labelsAdded: ["Blue"] }] }),
    finishUndo: async (_, items) => ({ status: items[0].undone ? "undone" : "applied" }),
  };
  const { undoJournal } = await import("../dist/tools/undo.js");
  const result = await undoJournal(main, "journal", false);
  assert.equal(result.undone, 0);
  assert.equal(result.failed.length, 1);
});

test("plan moves cannot use a server-specific Trash name even when trash is enabled", async () => {
  const { imap, run } = planFixture("move", "Papierkorb");
  imap.isArchiveFolder = async () => false;
  imap.isTrashFolder = async () => true;
  imap.moveEmail = async () => ({});
  assert.equal((await run()).failed.length, 1);
});

test("H3 thread action results, citations and unattempted ids keep the account", async () => {
  const { ctx, work } = context();
  const next = createEmailId("INBOX", 8, "1");
  const last = createEmailId("INBOX", 9, "1");
  work.localIndexService.getThreadById = async () => ({ id: "t", messages: [emailId, next, last].map(primaryEmailId => ({ primaryEmailId })) });
  work.imapService.markEmailRead = async id => {
    if (id === next) throw new Error("offline");
    return { emailId: id };
  };
  const result = await handleMessageActionTool("apply_thread_action", { threadId: "work::t", action: "mark_read", continueOnError: false }, ctx);
  assert.equal(data(result).results[0].result.emailId, workId);
  assert.deepEqual(data(result).notAttempted, ["work::" + last]);
  assert.deepEqual(result.content.slice(1).map(link => link.name), ["work::t", workId]);
});

test("H6 part selection cannot be combined with excluding attachments", async () => {
  const { ctx } = context();
  await assert.rejects(handleSendingTool("forward_email", { emailId, to: me, dryRun: true, attachmentParts: ["2"], includeAttachments: false }, ctx), /includeAttachments/);
});

test("M12 one unreadable chain does not hide another account's verification", async () => {
  const { work, ctx } = context();
  work.auditService.verify = async () => { throw new Error("unreadable"); };
  const result = data(await handleDiagnosticTool("verify_audit_log", {}, ctx));
  assert.equal(result.ok, false);
  assert.deepEqual(result.accounts.map(a => a.ok), [true, false]);
});

test("M2 a verified undo retry clears the previous failure", async () => {
  const { imap, run, plan } = planFixture("label", "Blue");
  plan.applied = [{ n: 1, ok: true, error: "undo failed: offline", undo: { kind: "unlabel", emailId, label: "Blue" } }];
  imap.updateMessageLabels = async () => ({ removed: ["Labels/Blue"], notFound: [] });
  const result = await run("undo_plan");
  assert.equal(result.undone, 1);
  assert.deepEqual(result.failed, []);
});

test("M3 an unverified read change never creates an undo", async () => {
  const { imap, run, plan } = planFixture("mark_read");
  imap.getEmailById = async () => ({ isRead: false });
  imap.markEmailRead = async () => ({ notApplied: ["\\Seen"] });
  assert.equal((await run()).failed.length, 1);
  assert.equal(plan.applied[0].undo, undefined);
});

test("audit entries without string timestamps sort as oldest across accounts", async () => {
  const { main, work, ctx } = context();
  main.logs.push({ timestamp: "2026-01-02" }, {});
  work.logs.push({ timestamp: 123 }, { timestamp: "2026-01-01" });
  const page = async args => data(await handleDiagnosticTool("get_audit_logs", args, ctx));
  assert.deepEqual((await page({})).map(r => r.timestamp), [undefined, 123, "2026-01-01", "2026-01-02"]);
  assert.deepEqual((await page({ limit: 2 })).map(r => r.timestamp), ["2026-01-01", "2026-01-02"]);
});
