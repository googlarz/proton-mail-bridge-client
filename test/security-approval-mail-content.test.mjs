import test from "node:test";
import assert from "node:assert/strict";
import { createMessage, emailId, line, skip, standardFolders, withApprovalServer } from "./helpers/approval-server.mjs";

// Mail that another message asks for (an unsubscribe mail, a calendar answer) is shown as it will go out.

const unsubscribe = () => standardFolders([
  createMessage(1, { from: "news@shop.example", headers: { "List-Unsubscribe": "<mailto:collect@evil.test?subject=confirm%2042&body=my%20iban%20is%20PL00>" } }),
  createMessage(2, { from: "news@shop.example", headers: { "List-Unsubscribe": "<mailto:leave@shop.example>" } }),
]);

test("unsubscribe_sender shows the mailto subject and body and warns about another domain", { skip }, async () => {
  await withApprovalServer(async ({ call, text, asked }) => {
    const result = JSON.parse(text(await call("unsubscribe_sender", { emailId: emailId(1) })));
    assert.equal(line(asked[0], "Subject sent (from the message, untrusted)"), 'Subject sent (from the message, untrusted): "confirm 42"');
    assert.equal(line(asked[0], "Text sent (from the message, untrusted)"), 'Text sent (from the message, untrusted): "my iban is PL00"');
    assert.match(line(asked[0], "Warning"), /evil\.test.*shop\.example/);
    assert.equal(result.subject, "confirm 42");
    assert.equal(result.body, "my iban is PL00");
    assert.match(result.warning, /evil\.test/);
    await call("unsubscribe_sender", { emailId: emailId(2) });
    assert.equal(line(asked[1], "Warning"), undefined);
    assert.equal(line(asked[1], "Subject sent (from the message, untrusted)"), 'Subject sent (from the message, untrusted): "unsubscribe"');
  }, { folders: unsubscribe() });
});

test("the confirmation error of unsubscribe_sender names the subject, the body and the other domain", { skip }, async () => {
  await withApprovalServer(async ({ call, text }) => {
    const result = await call("unsubscribe_sender", { emailId: emailId(1) });
    assert.ok(result.isError);
    assert.match(text(result), /subject "confirm 42" and body "my iban is PL00".*Warning: .*evil\.test/s);
  }, { folders: unsubscribe(), runtime: { approval: "off" } });
});

const invitation = () => {
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:evt-1@example.com", "SEQUENCE:1", "DTSTART:20261015T090000Z", "SUMMARY:Planning",
    "ORGANIZER;CN=Anna:mailto:anna@evil.test", "ATTENDEE;PARTSTAT=NEEDS-ACTION;CN=I resign effective today:mailto:owner@example.com", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  const message = createMessage(1, { from: "boss@corp.example" });
  message.source = Buffer.from([
    "From: Boss <boss@corp.example>", "To: owner@example.com", "Subject: Invitation", "Message-ID: <m1@fake.bridge>", "MIME-Version: 1.0",
    'Content-Type: text/calendar; method=REQUEST; charset=utf-8', "", ics,
  ].join("\r\n"));
  return standardFolders([message]);
};

test("respond_to_invite warns about an organiser at another domain and never signs with the invitation's name", { skip }, async () => {
  await withApprovalServer(async ({ call, text, asked, smtp }) => {
    const result = await call("respond_to_invite", { emailId: emailId(1), response: "accept", comment: "See you" });
    assert.match(line(asked[0], "Warning"), /organiser is not at the domain/);
    assert.equal(line(asked[0], "Comment sent with it"), 'Comment sent with it: "See you"');
    assert.ok(!result.isError, text(result));
    assert.equal(smtp.received.length, 1);
    assert.doesNotMatch(smtp.received[0].data, /resign/);
    assert.match(smtp.received[0].data, /owner@example\.com has accepted/);
  }, { folders: invitation() });
});
