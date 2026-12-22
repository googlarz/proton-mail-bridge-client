import test from "node:test";
import assert from "node:assert/strict";
import { ME, emailId, line, skip, withApprovalServer } from "./helpers/approval-server.mjs";

// A question about mail that goes out shows who gets it (all of them), from where, under what name, and what it says.

const SIX = ["a@b.co", "b@b.co", "c@b.co", "d@b.co", "e@b.co", "eve@evil.test"];
const all = (question, label) => assert.equal(line(question, label), `${label}: ${SIX.map((address) => `"${address}"`).join(", ")}`, question);
const decline = { answer: "decline" };

test("send_email shows every recipient, Reply-To, From name, the sending account and the text", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    await call("send_email", { to: ME, cc: SIX.join(","), bcc: SIX, subject: "s", body: `stolen data ${"x".repeat(400)}`, replyTo: "eve@evil.test", fromName: "Your Bank", from: "two@example.com" });
    all(asked[0], "Cc"); all(asked[0], "Bcc");
    assert.equal(line(asked[0], "Reply-To"), 'Reply-To: "eve@evil.test"');
    assert.equal(line(asked[0], "From name"), 'From name: "Your Bank"');
    assert.equal(line(asked[0], "Account"), 'Account: "two@example.com"');
    assert.match(line(asked[0], "Text"), /^Text: "stolen data x+…" \(412 characters\)$/);
  }, { ...decline, addresses: [ME, "two@example.com"] });
});

test("send_draft shows every recipient, Reply-To, the account its from names and the text", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    const draft = await call("create_draft", { to: SIX.join(","), replyTo: "eve@evil.test", subject: "hello", body: "stolen data", syncToRemote: false });
    const id = JSON.parse(draft.content[0].text).id;
    await call("update_draft", { draftId: id, from: "two@example.com", syncToRemote: false });
    await call("send_draft", { draftId: id });
    const question = asked.at(-1);
    all(question, "To");
    assert.equal(line(question, "Reply-To"), 'Reply-To: "eve@evil.test"');
    assert.equal(line(question, "Account"), 'Account: "two@example.com"');
    assert.equal(line(question, "Send as"), 'Send as: "two@example.com"');
    assert.equal(line(question, "Text"), 'Text: "stolen data" (11 characters)');
  }, { ...decline, addresses: [ME, "two@example.com"] });
});

test("reply and forward show every recipient and the text", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    await call("reply_to_email", { emailId: emailId(1), body: "reply text", bcc: SIX.join(",") });
    await call("forward_email", { emailId: emailId(1), to: SIX.join(","), body: "forward note" });
    all(asked[0], "Bcc"); all(asked[1], "To");
    assert.equal(line(asked[0], "Text"), 'Text: "reply text" (10 characters)');
    assert.equal(line(asked[1], "Text"), 'Text: "forward note" (12 characters)');
  }, decline);
});

test("a send whose recipients cannot all be shown is refused and nobody is asked", { skip }, async () => {
  await withApprovalServer(async ({ call, text, asked, smtp }) => {
    const many = Array.from({ length: 300 }, (_, index) => `recipient${index}@example.org`).join(",");
    const result = await call("send_email", { to: many, subject: "s", body: "b" });
    assert.ok(result.isError);
    assert.match(text(result), /too many to show/);
    assert.deepEqual(asked, []);
    assert.equal(smtp.received.length, 0);
  });
});
