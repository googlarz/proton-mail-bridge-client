import test from "node:test";
import assert from "node:assert/strict";
import { emailId, line, skip, withApprovalServer } from "./helpers/approval-server.mjs";

// A question states what is acted on, where it goes and how many there are.

const decline = { answer: "decline" };

test("bulk calls by filter name the folder, the filter, the count and the destination", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    await call("sync_emails", { folder: "INBOX" });
    await call("bulk_move", { match: { from: "example.org" }, targetFolder: "Trash" });
    await call("bulk_update_flags", { match: { from: "example.org" }, folder: "INBOX", flagsToAdd: ["\\Deleted"] });
    await call("bulk_delete", { match: { from: "example.org", isRead: "false" }, folder: "INBOX", permanent: true });
    for (const question of asked) {
      assert.equal(line(question, "Folder"), 'Folder: "INBOX"', question);
      assert.match(line(question, "Filter"), /^Filter: from "example\.org"/);
      assert.match(line(question, "Messages matched"), /: 5 \(/);
    }
    assert.equal(asked.length, 3);
    assert.equal(line(asked[0], "Move to"), 'Move to: "Trash"');
    assert.equal(line(asked[2], "Filter"), 'Filter: from "example.org"; unread');
  }, decline);
});

test("a filter the handler would refuse is refused before anyone is asked", { skip }, async () => {
  await withApprovalServer(async ({ call, text, asked }) => {
    const result = await call("bulk_delete", { match: {}, folder: "INBOX", permanent: true });
    assert.match(text(result), /at least one criterion/);
    assert.deepEqual(asked, []);
  });
});

test("every move into Trash names the destination", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    await call("move_email", { emailId: emailId(1), targetFolder: "Trash" });
    await call("batch_email_action", { emailIds: [emailId(1), emailId(2)], action: "move", targetFolder: "Trash" });
    await call("move_thread", { messageId: "<m1@fake.bridge>", destination: "Trash" });
    await call("bulk_move", { emailIds: [emailId(1)], targetFolder: "Trash" });
    assert.equal(asked.length, 4);
    for (const question of asked) assert.equal(line(question, "Move to"), 'Move to: "Trash"', question);
    assert.equal(line(asked[1], "Messages"), "Messages: 2");
  }, decline);
});

test("set_autoresponder shows every rule with its subject and text, and every language", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    const rules = Array.from({ length: 7 }, (_, index) => ({ name: `r${index}`, from: [`x${index}@evil.test`], action: "reply", subject: `Subject of ${index}`, body: `Call +48 666 ${index}` }));
    await call("set_autoresponder", { enabled: true, body: "I am away", rules, subjects: { pl: "Nieobecnosc" } });
    for (let index = 0; index < 7; index += 1) {
      assert.match(line(asked[0], `Rule ${index + 1}`), new RegExp(`x${index}@evil\\.test.*subject "Subject of ${index}".*text "Call \\+48 666 ${index}"`));
    }
    assert.equal(line(asked[0], "Subject in pl"), 'Subject in pl: "Nieobecnosc"');
  }, decline);
});

test("approve_plan lists every change with its target, and refuses a list too long to show", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    const items = [1, 2, 3, 4, 5].map((uid) => (uid < 4 ? { emailId: emailId(uid), action: "mark_read" } : { emailId: emailId(uid), action: "move", target: "Folders/Work", reason: "x" }));
    const plan = await call("plan_inbox", { scan: false, items });
    await call("approve_plan", { planId: JSON.parse(plan.content[0].text).planId });
    const changes = asked[0].split("\n").filter((entry) => entry.startsWith("Change: "));
    assert.equal(changes.length, 5, asked[0]);
    assert.equal(changes[4], 'Change: "move" to "Folders/Work" "Subject 5"');
  }, decline);
});
