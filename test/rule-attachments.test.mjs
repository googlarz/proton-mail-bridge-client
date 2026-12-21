import test from "node:test";
import assert from "node:assert/strict";
import { simpleParser } from "mailparser";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { forwardMessage } from "../dist/tools/rules-runner.js";

test("forwarding reads MIME once and retains distinct names for identical bytes", async () => {
  const source = [
    'Content-Type: multipart/mixed; boundary="mix"', "", "--mix", "Content-Type: text/plain", "", "body",
    ...["one.txt", "two.txt"].flatMap((name) => ["--mix", "Content-Type: text/plain", `Content-Disposition: attachment; filename="${name}"`, "", "same"]),
    "--mix--", "",
  ].join("\r\n");
  const runtime = {};
  const imapService = new SimpleIMAPService({ runtime });
  let reads = 0;
  imapService.getParsedMailDetail = async () => {
    reads++;
    const parsed = await simpleParser(source);
    return { parsed, detail: { id: "INBOX::1", from: [], to: [], cc: [], subject: "hello", text: "body", attachments: imapService.mapParsedAttachments(parsed) } };
  };
  const sent = [];
  const bundle = { imapService, smtpService: { sendEmail: async (input) => sent.push(input) }, auditService: { record: async () => {} } };
  await forwardMessage(bundle, "INBOX::1", ["pat@example.org"]);
  assert.deepEqual(sent[0].attachments.map((item) => item.filename), ["one.txt", "two.txt"]);
  assert.equal(reads, 1);
  runtime.maxAttachmentBytes = 7;
  await assert.rejects(forwardMessage(bundle, "INBOX::1", ["pat@example.org"]), /limit/);
  assert.equal(sent.length, 1);
});

test("malformed documents exhaust the indexing attempt budget and report skipped parts", async () => {
  const warnings = [];
  const imap = new SimpleIMAPService({}, { warn: (...args) => warnings.push(args) });
  const attachments = Array.from({ length: 10 }, () => ({ contentType: "application/pdf", content: Buffer.from("broken") }));
  assert.equal(await imap.extractDocumentSearchText({ attachments }), undefined);
  assert.equal(warnings[0]?.[2].skipped, 2);
});
