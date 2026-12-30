import test from "node:test";
import assert from "node:assert/strict";
import { buildApprovalMessage } from "../dist/utils/approval.js";
import { isGatedAction, MailTaint, withRiskScan } from "../dist/utils/mail-security.js";
import { projectFields } from "../dist/utils/helpers.js";

const lookups = (extra = {}) => ({
  account: () => "owner@example.com",
  subject: async () => undefined,
  target: async () => ({ to: ["a@x.example"], cc: [], bcc: [] }),
  attachmentFiles: async () => ({ files: [] }),
  ...extra,
});

test("the automatic reply question shows the return date and backup contact, and says what is cut", async () => {
  const rule = { enabled: true, subject: "Away", body: "B".repeat(400), replyEveryDays: 4, returnDate: "2027-01-05", backupContact: "Bo, bo@x.example" };
  const question = await buildApprovalMessage("set_autoresponder", {}, lookups({ autoresponder: async () => rule }));
  assert.match(question, /\nReturn date: "2027-01-05"/);
  assert.match(question, /\nBackup contact: "Bo, bo@x\.example"/);
  assert.match(question, /\nShown only in part: reply text \(400 characters\)/);
});

test("only a pure switch-off of the automatic reply passes the gate", () => {
  const declared = new Set(["enabled", "body", "confirmed"]);
  assert.equal(isGatedAction("set_autoresponder", { enabled: false }, declared), false);
  assert.equal(isGatedAction("set_autoresponder", { enabled: false, body: "send money to x" }, declared), true);
});

test("send, reply and forward questions list the attachments given in the call", async () => {
  const attachments = [{ filename: "secrets.zip", content: Buffer.alloc(1234).toString("base64") }];
  for (const name of ["send_email", "reply_to_email", "reply_all_email", "forward_email"]) {
    const question = await buildApprovalMessage(name, { to: "a@x.example", emailId: "INBOX::1::1", body: "hi", attachments }, lookups());
    assert.match(question, /\nAttachment: "secrets\.zip", 1234 bytes/, name);
  }
});

test("set_rule shows a long forwarding address in full", async () => {
  const address = `${"a".repeat(60)}@${"b".repeat(60)}.example`;
  const rule = { effective: { name: "f", enabled: true, when: { from: ["x@y.example"] }, actions: { forwardTo: [address] } } };
  const question = await buildApprovalMessage("set_rule", {}, lookups({ rule: async () => rule }));
  assert.ok(question.includes(address), question);
});

test("a listing with a high-risk verdict taints the session, also when fields leaves it out", async () => {
  const taint = new MailTaint();
  const listed = projectFields([{ id: "INBOX::1::1", subject: "hi", securityLevel: "high", attachments: [] }], ["subject"]);
  const handler = withRiskScan(taint, async () => ({ content: [{ type: "text", text: JSON.stringify({ emails: listed }) }] }));
  await handler({});
  assert.equal(taint.current()?.emailId, "INBOX::1::1");

  const clean = new MailTaint();
  await withRiskScan(clean, async () => ({ content: [{ type: "text", text: JSON.stringify({ emails: [{ id: "x", securityLevel: "ok" }] }) }] }))({});
  assert.equal(clean.current(), undefined);
});

test("the delete_draft question says when the Proton Drafts copy goes too", async () => {
  const synced = { to: ["a@x.example"], cc: [], bcc: [], subject: "S", body: "B", remoteDraft: { emailId: "Drafts::7" } };
  const ask = (args, draft) => buildApprovalMessage("delete_draft", { draftId: "d1", ...args }, lookups({ draft: async () => draft }));
  assert.match(await ask({ deleteRemote: true }, synced), /Proton Drafts/);
  assert.match(await ask({ deleteRemote: "true" }, synced), /Proton Drafts/);
  assert.match(await ask({ deleteRemote: true }, undefined), /Proton Drafts/, "a draft that cannot be read may have one");
  assert.doesNotMatch(await ask({}, synced), /Proton Drafts/);
  assert.doesNotMatch(await ask({ deleteRemote: true }, { ...synced, remoteDraft: undefined }), /Proton Drafts/);
});
