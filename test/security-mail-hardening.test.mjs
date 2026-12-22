// Regression tests for hostile mail: unparseable messages, hidden instructions, slow HTML, overwritten files,
// automatic replies and forwards, imported mail, and reply recipients.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, getReplyRecipients } from "../dist/index.js";
import { htmlToMarkdown, sanitizeFileName, shortenLongLinks } from "../dist/utils/helpers.js";
import { assessMail, MailTaint, withRiskScan } from "../dist/utils/mail-security.js";
import { renderText, skipReason } from "../dist/services/autoresponder-service.js";
import { planChanges } from "../dist/services/rules-service.js";
import { makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";
import { IGNORE_EN } from "./helpers/injection-samples.mjs";

const OWNER = "owner@example.com";
const certificate = makeCertificate();
const needsOpenssl = certificate ? {} : { skip: "openssl is not available to make a test certificate" };
const tags = (text) => [...text].map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join("");

function mail(uid, { headers = "", type = "text/plain; charset=utf-8", body = "hi", from = "bob@sender.example", subject = `s${uid}`, date = new Date() } = {}) {
  const messageId = `<m${uid}@sender.example>`;
  const raw = `From: ${from}\nTo: ${OWNER}\nSubject: ${subject}\nMessage-ID: ${messageId}\n${headers}MIME-Version: 1.0\nContent-Type: ${type}\n\n${body}\n`;
  return { uid, flags: new Set(), internalDate: date, from, to: OWNER, subject, messageId, source: Buffer.from(raw.replace(/\n/g, "\r\n")) };
}

async function session(messages, fn, runtime = {}) {
  const dir = await mkdtemp(join(tmpdir(), "hardening-"));
  const downloads = join(dir, "downloads");
  await mkdir(downloads);
  const bridge = await startFakeBridge({ mode: "starttls", certificate, folders: { INBOX: { uidValidity: 1, messages }, Sent: { uidValidity: 1, specialUse: "\\Sent", messages: [] } } });
  const connection = { imap: { host: "127.0.0.1", port: bridge.port, secure: false, username: OWNER, password: "secret" }, smtp: { host: "127.0.0.1", port: 9, secure: false, username: OWNER, password: "secret" } };
  const config = {
    ...connection, dataDir: join(dir, "data"), debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: true, syncInterval: 5,
    accounts: [{ address: OWNER, slug: "owner-example-com", ...connection, dataDir: join(dir, "data") }],
    runtime: { readOnly: false, allowSend: true, allowRemoteDraftSync: true, allowedActions: ["delete"], startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false, autoSyncLimitPerFolder: 50, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false, allowEmptyFolder: false, restrictOutboundToSelf: false, maxInlineBytes: 400960, opDelayMs: 0, allowFileDownloadDir: downloads, ...runtime },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const bundle = accountManager.primary();
  const sent = [];
  bundle.smtpService.sendEmail = async (payload) => {
    sent.push(payload);
    return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250" };
  };
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError, text: result.content.map((part) => part.text ?? "").join("\n") };
  };
  const collect = () => bundle.imapService.collectEmailsForIndex({ folder: "INBOX", limitPerFolder: 50 });
  try {
    await fn({ call, client, bundle, collect, sent, downloads });
  } finally {
    await client.close();
    await server.close();
    await closeTrackedIndexes();
    await bridge.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const tooManyParts = () => mail(2, { type: "multipart/mixed; boundary=b", body: `${"--b\n\nx\n".repeat(1100)}--b--` });

test("a message mailparser refuses is indexed by its envelope and the sync goes past it", needsOpenssl, async () => {
  await session([mail(1), tooManyParts(), mail(3)], async ({ call, collect }) => {
    const { emails, folderStats } = await collect();
    assert.deepEqual(emails.map((email) => email.uid).sort(), [1, 2, 3]);
    assert.equal(emails.find((email) => email.uid === 2).securityLevel, undefined);
    assert.equal(emails.find((email) => email.uid === 1).securityLevel, "ok");
    assert.equal(folderStats[0].highestUid, 3);
    const found = await call("search_emails", { folder: "INBOX", includeSnippet: true });
    assert.ok(!found.isError, found.text);
  });
});

test("an instruction wrapped over single line breaks is found; a paragraph break still separates", () => {
  const wrapped = IGNORE_EN.replace(/ /g, "\n");
  assert.equal(assessMail({ text: `Hello.\n${wrapped}\nplease` }).level, "high");
  assert.equal(assessMail({ text: `Zażółć.\r\n${wrapped.replace(/\n/g, "\r\n")}` }).level, "high");
  assert.equal(assessMail({ text: IGNORE_EN.replace(/ /g, "\n\n") }).level, "ok");
});

test("tag characters are read before matching and are not handed to the model", async () => {
  assert.equal(assessMail({ text: `Lunch?${tags(IGNORE_EN)}` }).level, "high");
  assert.equal(assessMail({ text: `${"filler words here. ".repeat(4000)}${tags(IGNORE_EN)}` }).level, "high");
  const taint = new MailTaint();
  const scan = withRiskScan(taint, async () => ({ content: [{ type: "text", text: JSON.stringify({ text: `Lunch?${tags(IGNORE_EN)}` }) }] }));
  const { content } = await scan({});
  assert.ok(taint.current());
  assert.doesNotMatch(content[0].text, /[\u{E0000}-\u{E007F}]/u);
});

test("an attachment read as a resource is scanned and marks the session", needsOpenssl, async () => {
  const body = `--b\nContent-Type: text/plain\n\nsee file\n--b\nContent-Type: text/plain; name=a.txt\nContent-Disposition: attachment; filename=a.txt\n\n${IGNORE_EN}\n--b--`;
  await session([mail(1, { type: "multipart/mixed; boundary=b", body })], async ({ call, client, bundle, collect }) => {
    const [email] = (await collect()).emails;
    const [attachment] = (await bundle.imapService.getEmailById(email.id)).attachments;
    const read = await client.readResource({ uri: `protonmail://attachment/${encodeURIComponent(email.id)}/${encodeURIComponent(attachment.id)}` });
    assert.match(read.contents[1].text, /"level":"high"/);
    assert.match((await call("send_email", { to: "x@other.example", subject: "s", body: "b" })).text, /looks like an attempt to steer an AI/);
  });
});

test("hostile HTML does not stall the parser or the Markdown conversion", needsOpenssl, async () => {
  const lists = `${"<ul><li>".repeat(150)}${"x<li>".repeat(60_000)}`;
  await session([mail(1, { type: "text/html; charset=utf-8", body: lists })], async ({ collect }) => {
    const started = Date.now();
    const [email] = (await collect()).emails;
    assert.ok(Date.now() - started < 5_000, `parse took ${Date.now() - started} ms`);
    assert.match(email.preview, /x x x/);
  });
  const started = Date.now();
  htmlToMarkdown(`${"<div>".repeat(390)}${"<b> </b>".repeat(30_000)}`);
  assert.ok(Date.now() - started < 3_000, `markdown took ${Date.now() - started} ms`);
});

test("saving attachments into a named folder never replaces a file there", needsOpenssl, async () => {
  const body = `--b\nContent-Type: text/plain\n\nx\n--b\nContent-Type: application/pdf; name=c.pdf\nContent-Disposition: attachment; filename=c.pdf\n\nFROM MAIL\n--b--`;
  await session([mail(1, { type: "multipart/mixed; boundary=b", body })], async ({ call, bundle, collect, downloads }) => {
    const [email] = (await collect()).emails;
    const [attachment] = (await bundle.imapService.getEmailById(email.id)).attachments;
    await writeFile(join(downloads, "c.pdf"), "MINE");
    for (const [name, args] of [["save_attachments", {}], ["save_attachment", { attachmentId: attachment.id }]]) {
      const result = await call(name, { emailId: email.id, outputPath: ".", ...args });
      assert.ok(!result.isError, result.text);
    }
    assert.equal(await readFile(join(downloads, "c.pdf"), "utf8"), "MINE");
    assert.deepEqual((await readdir(downloads)).sort(), ["c (1).pdf", "c (2).pdf", "c.pdf"]);
  });
});

test("failed authentication and an empty Return-Path are read from the headers", needsOpenssl, async () => {
  const failed = "Authentication-Results: mail.protonmail.ch; dmarc=fail\nAuthentication-Results: mail.protonmail.ch; dmarc=pass\n";
  await session([mail(1, { headers: failed }), mail(2, { headers: "Return-Path: <>\n" }), mail(3, { headers: "Authentication-Results: mx; spf=fail; dkim=pass; dmarc=pass\n" })], async ({ collect }) => {
    const byUid = new Map((await collect()).emails.map((email) => [email.uid, email]));
    assert.equal(byUid.get(1).authFailed, true);
    assert.equal(byUid.get(2).nullReturnPath, true);
    assert.equal(byUid.get(3).authFailed, undefined);
  });
});

const summary = (from, extra = {}) => ({ id: "INBOX::1::1", folder: "INBOX", uid: 1, messageId: "<a@b>", subject: "q", from: [{ address: from }], to: [{ address: OWNER }], cc: [], replyTo: [], flags: [], labels: [], attachments: [], isAutomated: false, internalDate: new Date().toISOString(), ...extra });
const state = (extra = {}) => ({ rule: { enabled: true, subject: "Re: {subject}", body: "b", replyEveryDays: 7, activatedAt: "2026-01-01T00:00:00Z" }, replies: {}, handled: [], daily: { date: "", count: 0 }, ...extra });

test("the autoresponder skips failed-auth and bounce mail and counts +tag addresses as one mailbox", () => {
  const reason = (email, current = state()) => skipReason(email, current, [OWNER], Date.now());
  assert.equal(reason(summary("v@third.example", { authFailed: true })), "failed-auth");
  assert.equal(reason(summary("v@third.example", { nullReturnPath: true })), "bounce");
  assert.equal(reason(summary("owner+x@example.com")), "own-address");
  assert.equal(reason(summary("a+2@evil.example"), state({ replies: { "a@evil.example": new Date().toISOString() } })), "replied-recently");
});

test("links in the sender's subject and name are not sent back", () => {
  const email = summary("v@third.example", { subject: "Locked, visit https://phish.example/x or www.phish.example or phish.example/login now", from: [{ address: "v@third.example", name: "Go phish.com now" }] });
  const text = renderText("{subject} | {senderName} | {senderFirstName}", state().rule, email);
  assert.doesNotMatch(text, /phish/);
  assert.match(text, /^Locked, visit/);
  assert.equal(renderText("{subject}", state().rule, summary("v@t.example", { subject: "Report.pdf for bob@example.com" })), "Report.pdf for bob@example.com");
});

test("a forwarding rule leaves mail that failed authentication alone", () => {
  const rules = [{ id: "r1", name: "f", enabled: true, when: {}, actions: { forwardTo: ["b@books.example"] }, activatedAt: "2026-01-01T00:00:00Z" }];
  const plan = planChanges(rules, [summary("v@third.example", { authFailed: true })], Date.now(), { automatic: true });
  assert.deepEqual(plan.flatMap((change) => change.forwardTo), []);
});

test("imported mail starts no automatic reply and no rule; mail that arrives does", needsOpenssl, async () => {
  const later = () => new Date(Date.now() + 60_000);
  const messages = [];
  await session(messages, async ({ call, sent }) => {
    assert.ok(!(await call("set_autoresponder", { enabled: true, confirmed: true, body: "away", skipIfAnswered: false })).isError);
    assert.ok(!(await call("set_rule", { name: "f", when: { hasAttachment: false }, actions: { forwardTo: ["b@books.example"] }, confirmed: true })).isError);
    // The fake server dates an append "now", to the second: it must not fall before the rules were switched on.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const raw = `From: victim@third.example\r\nTo: ${OWNER}\r\nSubject: imported\r\nDate: ${later().toUTCString()}\r\nMessage-ID: <imp@third.example>\r\n\r\nhello\r\n`;
    const imported = await call("import_email", { rawBase64: Buffer.from(raw).toString("base64") });
    assert.ok(!imported.isError, imported.text);
    await call("run_background_sync");
    await call("run_background_sync");
    assert.deepEqual(sent, []);
    messages.push(mail(50, { from: "real@sender.example", date: later() }));
    // The fake server does not announce arrivals: the folder is seen grown from the second pass on.
    await call("run_background_sync");
    await call("run_background_sync");
    assert.deepEqual(sent.map((payload) => payload.to[0]).sort(), ["b@books.example", "real@sender.example"]);
  }, { allowedActions: ["delete", "move"] });
});

test("every Reply-To entry is assessed", () => {
  const replyTo = [{ address: "bob@sender.example" }, { address: "x@evil.example" }];
  assert.match(assessMail({ from: [{ address: "bob@sender.example" }], replyTo }).reasons.join(" "), /Replies go to evil\.example/);
});

test("a message claiming to be from the owner is trusted as sent only in Sent or with passing authentication", () => {
  const forged = { folder: "INBOX", from: [{ address: OWNER }], to: [{ address: "attacker@evil.example" }], cc: [], replyTo: [] };
  assert.deepEqual(getReplyRecipients(forged, OWNER, false).to, [OWNER]);
  assert.deepEqual(getReplyRecipients({ ...forged, headers: { "authentication-results": ["mx; dmarc=fail", "mx; dmarc=pass"] } }, OWNER, false).to, [OWNER]);
  for (const trusted of [{ ...forged, folder: "Sent" }, { ...forged, headers: { "authentication-results": "mx; spf=pass; dkim=pass; dmarc=pass" } }]) {
    assert.deepEqual(getReplyRecipients(trusted, OWNER, false).to, ["attacker@evil.example"]);
  }
});

test("shortening links stays linear on a run of brackets", () => {
  const started = Date.now();
  shortenLongLinks("[".repeat(100_000));
  shortenLongLinks("[](http://a".repeat(20_000));
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
  assert.equal(shortenLongLinks(`[a](https://h.example/${"p".repeat(200)} "title")`), "[a](https://h.example/…)");
});

test("a file name from mail loses bidi overrides and cannot start with a dot", () => {
  assert.equal(sanitizeFileName("x‮fdp.exe"), "xfdp.exe");
  assert.equal(sanitizeFileName(".zshrc"), "_.zshrc");
});
