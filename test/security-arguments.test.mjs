import test from "node:test";
import assert from "node:assert/strict";
import { parseToolArguments } from "../dist/tools/args.js";
import { emailId, line, skip, withApprovalServer } from "./helpers/approval-server.mjs";

// The approval question and the handler must read the same arguments: validated against the declared schema once, first.

const UIDS = [1, 2, 3, 4, 5];
const allFive = ["1[]", "2[]", "3[]", "4[]", "5[]"];

for (const [name, extra] of [
  ["bulk_delete", { permanent: true }],
  ["bulk_update_flags", { flagsToAdd: ["\\Deleted"] }],
  ["bulk_move", { targetFolder: "Trash" }],
]) {
  test(`${name}: emailIds given as a text next to a match is refused before anyone is asked`, { skip }, async () => {
    await withApprovalServer(async ({ call, text, asked, box }) => {
      const result = await call(name, { emailIds: emailId(1), match: { from: "example.org" }, folder: "INBOX", ...extra });
      assert.ok(result.isError, text(result));
      assert.match(text(result), /emailIds must be an array/);
      assert.deepEqual(asked, []);
      assert.deepEqual(box("INBOX"), allFive);
    });
  });
}

test("batch_email_action: a comma-separated emailIds is shown as the messages it names", { skip }, async () => {
  await withApprovalServer(async ({ call, asked, box }) => {
    await call("batch_email_action", { emailIds: UIDS.map((uid) => emailId(uid)).join(","), action: "delete" });
    assert.equal(line(asked[0], "Messages"), "Messages: 5");
    assert.match(asked[0], /subject "Subject 3"/);
    assert.deepEqual(box("INBOX"), []);
  });
});

test("flag_thread: an undeclared emailId is not put in the question", { skip }, async () => {
  await withApprovalServer(async ({ call, asked }) => {
    const result = await call("flag_thread", { emailId: emailId(1), messageId: "<m3@fake.bridge>", flagsToAdd: ["\\Deleted"] });
    assert.doesNotMatch(asked[0], /Subject 1/);
    assert.match(asked[0], /m3@fake\.bridge/);
    assert.match(result.content.at(-1).text, /does not accept "emailId"/);
  }, { answer: "decline" });
});

test("parseToolArguments reads the spellings the handlers accept and refuses the rest", () => {
  assert.deepEqual(parseToolArguments("bulk_delete", { dryRun: "true", permanent: "no", maxBatchSize: "5", confirmed: "", nothing: 1, folder: null }), { dryRun: true, permanent: false, maxBatchSize: 5 });
  assert.deepEqual(parseToolArguments("batch_email_action", { emailIds: "a, b;c", action: "trash" }), { emailIds: ["a", "b", "c"], action: "trash" });
  assert.deepEqual(parseToolArguments("send_email", { to: ["a@b.co", " c@d.co "] }), { to: "a@b.co,c@d.co" });
  assert.deepEqual(parseToolArguments("approve_plan", { planId: "p", items: ["1", 2] }), { planId: "p", items: [1, 2] });
  assert.deepEqual(parseToolArguments("set_contact", { address: "a@b.co", displayName: null, addTags: "vip" }), { address: "a@b.co", displayName: null, addTags: "vip" });
  assert.deepEqual(parseToolArguments("bulk_move", { expectedCount: "5" }), { expectedCount: "5" });
  assert.deepEqual(parseToolArguments("bulk_move", { expectedCount: "" }), { expectedCount: "" });
  for (const [name, args] of [
    ["bulk_delete", { emailIds: "a" }], ["bulk_delete", { emailIds: [1] }], ["bulk_delete", { match: "x" }], ["bulk_delete", { dryRun: "perhaps" }],
    ["update_message_flags", { flagsToAdd: [["\\Deleted"]] }], ["update_message_flags", { flagsToAdd: "\\Deleted" }],
    ["send_email", { subject: 5 }], ["send_test_email", { to: ["a@b.co"] }], ["approve_plan", { items: ["x"] }], ["get_emails", { limit: "many" }],
  ]) {
    assert.throws(() => parseToolArguments(name, args), (error) => error.name === "InvalidArgumentError", `${name} ${JSON.stringify(args)}`);
  }
});
