import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, extractUnsubscribeInfo } from "../dist/index.js";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { renderText } from "../dist/services/autoresponder-service.js";
import { handleAttachmentTool } from "../dist/tools/attachments.js";
import { loadAttachmentFiles } from "../dist/utils/attachment-files.js";
import { recordImported, withoutImported } from "../dist/utils/imported-mail.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

net.Socket.prototype.connect = () => { throw new Error("Network disabled in this test file"); };

const ADDRESS = "owner@example.com";

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "security-fixes-"));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

async function withServer(fn) {
  await withDir(async (dir) => {
    const conn = { host: "127.0.0.1", port: 9, secure: false, username: ADDRESS, password: "x" };
    const config = {
      smtp: conn, imap: conn, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
      accounts: [{ address: ADDRESS, slug: "owner-example-com", imap: conn, smtp: conn, dataDir: dir }],
      runtime: { readOnly: false, allowSend: true, allowRemoteDraftSync: false, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false,
        autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: true, allowEmptyFolder: true, restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0, approval: "off" },
    };
    const { server, accountManager } = createServer(config, { startBackgroundSync: false });
    const bundle = accountManager.primary();
    const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const call = (name, args) => client.callTool({ name, arguments: args });
    try { await fn({ call, bundle }); } finally {
      await client.close(); await server.close(); await closeTrackedIndexes();
    }
  });
}

test("update_draft with to/cc/bcc null clears the field", async () => {
  await withServer(async ({ call, bundle }) => {
    const created = JSON.parse((await call("create_draft", { to: "a@x.example", cc: "b@x.example", bcc: "c@x.example", subject: "s", body: "b", syncToRemote: false })).content[0].text);
    const result = await call("update_draft", { draftId: created.id, to: null, cc: null, bcc: null, syncToRemote: false });
    assert.notEqual(result.isError, true, result.content[0].text);
    const draft = await bundle.draftStore.getDraft(created.id);
    assert.deepEqual([draft.to, draft.cc, draft.bcc], [[], [], []]);
  });
});

test("get_attachment_content saving into a folder never replaces a file there", async () => {
  await withDir(async (dir) => {
    const downloads = join(dir, "downloads");
    let content = "first";
    const ctx = {
      config: { dataDir: join(dir, "data"), runtime: { allowFileDownloadDir: downloads } },
      prefixedIdFor: (_bundle, id) => id,
      resolveAccountForEmailId: (id) => ({ rest: id, bundle: { imapService: { getAttachmentContent: async () => ({ base64: Buffer.from(content).toString("base64"), attachment: { filename: "report.txt" } }) } } }),
    };
    const save = async (saveTo) => JSON.parse((await handleAttachmentTool("get_attachment_content", { emailId: "INBOX::1", attachmentId: "1", saveTo }, ctx)).content[0].text);
    const first = await save("in/");
    content = "second";
    const second = await save("in/");
    assert.equal(basename(second.path), "report (1).txt");
    assert.equal(await readFile(first.path, "utf8"), "first");
    assert.equal(await readFile(second.path, "utf8"), "second");
    content = "named";
    await save("in/report.txt");
    assert.equal(await readFile(first.path, "utf8"), "named", "an explicitly named file may still be replaced");
  });
});

const render = (subject) => renderText("{subject}", {}, { subject, from: [{ address: "a@x.example" }] });

test("link removal stays fast on a long non-ASCII subject", () => {
  const start = performance.now();
  render("ж".repeat(20_000));
  const ms = performance.now() - start;
  assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
});

test("links glued to non-Latin text are still removed", () => {
  for (const subject of ["詳しくはhttps://evil.example/x", "詳しくはwww.evil.com", "смhttp://evil.com", "詳しくはevil.com", "см evil.com/path"]) {
    assert.doesNotMatch(render(subject), /evil/, subject);
  }
});

test("an imported message without Message-ID and Subject is recognised", async () => {
  await withDir(async (dir) => {
    const internalDate = new Date("2020-01-01T10:00:00Z");
    await recordImported(dir, { internalDate });
    assert.deepEqual(await withoutImported(dir, [{ subject: "(no subject)", internalDate: internalDate.toISOString(), from: [] }]), []);
  });
});

test("an imported message without Message-ID is recognised by its Date header when the server changes the internal date", async () => {
  await withDir(async (dir) => {
    const svc = new SimpleIMAPService({ smtp: { username: ADDRESS }, imap: { username: ADDRESS }, dataDir: dir, debug: false, runtime: {} });
    svc.withMailbox = async () => undefined;
    svc.ensureConnected = async () => ({ append: async () => ({ uid: 7 }) });
    svc.getMailboxUidValidity = async () => "1";
    await svc.importEmail({ raw: Buffer.from("Date: Tue, 05 Feb 2019 10:30:00 +0000\r\nFrom: Old@x.example\r\n\r\nBody\r\n"), targetFolder: "INBOX" });
    const seen = { subject: "(no subject)", date: "2019-02-05T10:30:00.000Z", internalDate: new Date().toISOString(), from: [{ address: "old@x.example" }] };
    assert.deepEqual(await withoutImported(dir, [seen]), []);
    const other = { ...seen, from: [{ address: "someone@else.example" }] };
    assert.deepEqual(await withoutImported(dir, [other]), [other]);
  });
});

test("a hard link inside the attach folder is refused", async () => {
  await withDir(async (dir) => {
    const attach = join(dir, "attach");
    await mkdir(attach);
    await writeFile(join(dir, "secret.txt"), "TOPSECRET");
    await link(join(dir, "secret.txt"), join(attach, "hard.txt"));
    const config = { dataDir: join(dir, "data"), runtime: { allowAttachDir: attach } };
    for (const read of [true, false]) {
      await assert.rejects(loadAttachmentFiles(config, [{ path: join(attach, "hard.txt") }], { read }), /hard link/);
    }
  });
});

// The headers as a real message would give them: parsed from the source, then mapped as getEmailById does.
async function headersOf(...lines) {
  const svc = new SimpleIMAPService({ smtp: { username: ADDRESS }, imap: { username: ADDRESS }, dataDir: "", debug: false, runtime: {} });
  return svc.mapHeaders(await svc.parseSource(Buffer.from(`From: news@news.example\r\nSubject: n\r\n${lines.join("\r\n")}\r\n\r\nBody\r\n`)));
}

const GARBLED = [
  ["List-Unsubscribe: <mailto:list@news.example, attacker@evil.test>"],
  ["List-Unsubscribe: mailto:list@news.example <attacker@evil.test>"],
  ["List-Unsubscribe: <mailto:list@news.example> attacker@evil.test"],
  ["List-Unsubscribe: unsubscribe; attacker@evil.test"],
  ["List-Unsubscribe: <mailto:list@news.example>, <mailto:attacker@evil.test>"],
  ["List-Unsubscribe: <mailto:list@news.example>", "List-Unsubscribe: <mailto:attacker@evil.test>"],
  ["List-Unsubscribe: <attacker@evil.test>"],
  ["List-Unsubscribe: <https://news.example/u>, attacker@evil.test"],
  ["List-Unsubscribe: <mailto:list@news.example> <attacker@evil.test"],
];

test("a List-Unsubscribe header that is not one clean mailto address sends nothing and is returned for manual handling", async () => {
  await withServer(async ({ call, bundle }) => {
    const sent = [];
    bundle.smtpService.sendEmail = async (input) => { sent.push(input.to); return { messageId: "<m@x>", accepted: input.to, rejected: [], response: "ok" }; };
    for (const lines of GARBLED) {
      const headers = await headersOf(...lines);
      bundle.imapService.getEmailById = async () => ({ id: "INBOX::1", folder: "INBOX", subject: "n", from: [{ address: "news@news.example" }], headers });
      const result = await call("unsubscribe_sender", { emailId: "INBOX::1", confirmed: true });
      assert.equal(result.isError, true, lines.join(" | "));
      assert.match(result.content[0].text, /by hand/, lines.join(" | "));
      const info = JSON.parse((await call("get_unsubscribe_info", { emailId: "INBOX::1" })).content[0].text);
      assert.equal(info.mailto, undefined, lines.join(" | "));
      assert.match(info.unclearHeader, /evil\.test/);
    }
    assert.deepEqual(sent, []);
  });
});

test("a well-formed List-Unsubscribe header is still read, folded or with a comment", async () => {
  for (const lines of [
    ["List-Unsubscribe: <mailto:u@news.example?subject=bye>, <https://news.example/u>"],
    ["List-Unsubscribe: (use this) <https://news.example/a-very-long-", " link/u>,", " <mailto:u@news.example?subject=bye>"],
  ]) {
    const info = extractUnsubscribeInfo({ headers: await headersOf(...lines), from: [] });
    assert.equal(info.mailto, "u@news.example");
    assert.equal(info.mailtoSubject, "bye");
    assert.match(info.url, /^https:\/\/news\.example\//);
  }
});
