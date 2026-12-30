import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { TOOLS } from "../dist/tools/definitions.js";
import { sanitizeAuditValue } from "../dist/tools/audit.js";
import { parseDriveLinks, placeDriveLinks } from "../dist/utils/drive-links.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";
import { INJECTION } from "./helpers/injection-samples.mjs";

const ADDRESS = "owner@example.com";
const HEADING = "Files shared via Proton Drive:";
const URL_A = "https://drive.proton.me/urls/ABC123#s3cretKey";
const URL_B = "https://drive.proton.me/urls/XYZ789#otherKey";
const link = (extra = {}) => ({ url: URL_A, name: "report.pdf", expiresAt: "2099-03-01T12:00:00Z", passwordProtected: true, ...extra });
const count = (text, part) => text.split(part).length - 1;
const DETAIL = {
  id: "INBOX::1::1::abc", folder: "INBOX", uid: 1, subject: "Hello",
  from: [{ name: "Ann", address: "ann@example.com" }], to: [{ name: "", address: ADDRESS }], cc: [], bcc: [], replyTo: [],
  date: "2026-09-19T10:00:00.000Z", messageId: "<orig@example.com>", references: [],
  body: "original text", text: "original text", attachments: [], isRead: true, isStarred: false, flags: [], labels: [],
};
const BAD_DETAIL = { ...DETAIL, id: "INBOX::2::1::bad", subject: "Invoice", body: INJECTION, text: INJECTION };

async function withServer({ sync = false, approval, detail = DETAIL, answer = "accept" }, fn) {
  const dir = await mkdtemp(join(tmpdir(), "drive-links-"));
  const conn = { host: "127.0.0.1", port: 9, secure: false, username: ADDRESS, password: "x" };
  const config = {
    smtp: conn, imap: conn, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: ADDRESS, slug: "owner-example-com", imap: conn, smtp: conn, dataDir: dir }],
    runtime: {
      readOnly: false, allowSend: true, allowRemoteDraftSync: sync, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX",
      autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false,
      allowEmptyFolder: false, restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0,
      ...(approval ? { approval } : {}),
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const bundle = accountManager.primary();
  const sent = [];
  const uploaded = [];
  bundle.smtpService.sendEmail = async (payload) => { sent.push(payload); return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250" }; };
  bundle.imapService.getEmailById = async (id) => ({ ...(String(id).includes("bad") ? BAD_DETAIL : detail) });
  bundle.imapService.upsertRemoteDraft = async (input) => { uploaded.push(String(input.raw)); return { folder: "Drafts", uid: 7, emailId: "Drafts::7::1::d" }; };
  const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
  const asked = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return { action: answer }; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const ok = async (name, args) => {
    const result = await call(name, { syncToRemote: sync, ...args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const body = async (draftId) => (await bundle.draftStore.getDraft(draftId)).body;
  try {
    await fn({ call, ok, body, sent, asked, uploaded, bundle });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("only https public links on drive.proton.me are accepted, with the fragment kept", () => {
  for (const url of [URL_A, "https://drive.proton.me/urls/ABC123", "https://drive.proton.me:443/urls/ABC123#k"]) {
    assert.equal(parseDriveLinks([link({ url })])[0].url, url);
  }
  const hostile = [
    "http://drive.proton.me/urls/A#k",
    "https://drive.proton.me.evil.com/urls/A#k",
    "https://evil.com/urls/A#k",
    "https://evil.com/https://drive.proton.me/urls/A",
    "https://sub.drive.proton.me/urls/A",
    "https://drive-proton.me/urls/A",
    "https://dr\u0456ve.proton.me/urls/A",
    "https://\uFF44rive.proton.me/urls/A",
    "https://drive%2Eproton.me/urls/A",
    "https://DRIVE.proton.me/urls/A",
    "https://drive.proton.me./urls/A",
    "https://user@drive.proton.me/urls/A",
    "https://drive.proton.me:password@evil.com/urls/A",
    "https://drive.proton.me@evil.com/urls/A",
    "https://drive.proton.me:8443/urls/A",
    "https://drive.proton.me\\@evil.com/urls/A",
    "https:\\\\drive.proton.me\\urls\\A",
    "https:drive.proton.me/urls/A",
    "https://drive.proton.me/login",
    "https://drive.proton.me/urls/",
    "https://drive.proton.me/urls/../login",
    "https://drive.proton.me/urls/%2e%2e/login",
    "https://drive.proton.me/urlsX/A",
    " https://drive.proton.me/urls/A",
    "https://drive.proton.me/urls/A\n",
    "https://drive.proton.me/urls/A B",
    "https://drive.proton.me/urls/A\u0000",
    "https://drive.proton.me/urls/A\u202Egpj.exe",
    'https://drive.proton.me/urls/A"><script>',
    `https://drive.proton.me/urls/${"a".repeat(3000)}`,
    "javascript:alert(1)",
    "",
    42,
  ];
  for (const url of hostile) {
    assert.throws(() => parseDriveLinks([link({ url })]), /driveLinks\[0\]\.url/, JSON.stringify(url));
  }
});

test("expiry and passwordProtected are required, and no password is ever taken", () => {
  const now = Date.parse("2026-12-30T12:00:00Z");
  const parse = (extra) => parseDriveLinks([link(extra)], now);
  for (const expiresAt of [undefined, "", "tomorrow", "March 5 2099", "2099-02-30", "2099-13-01", 4102444800000]) {
    assert.throws(() => parse({ expiresAt }), /expiresAt is required/, String(expiresAt));
  }
  for (const expiresAt of ["2020-01-01", "2026-12-30T11:59:59Z", "2026-12-30T12:00:00Z"]) {
    assert.throws(() => parse({ expiresAt }), /must be in the future/, expiresAt);
  }
  // A date without a time is a day of this computer: today has already begun, so only a later day is in the future.
  const noon = new Date(2026, 11, 30, 12).getTime();
  assert.throws(() => parseDriveLinks([link({ expiresAt: "2026-12-30" })], noon), /must be in the future/);
  assert.equal(parseDriveLinks([link({ expiresAt: "2026-12-31" })], noon).length, 1);
  for (const passwordProtected of [undefined, "true", 1, null]) {
    assert.throws(() => parse({ passwordProtected }), /passwordProtected is required/);
  }
  for (const key of ["password", "linkPassword", "pwd"]) {
    assert.throws(() => parse({ [key]: "hunter2-value" }), (error) => /password is never accepted/.test(error.message) && !error.message.includes("hunter2-value"));
  }
  assert.throws(() => parse({ extra: 1 }), /unknown field "extra"/);
  assert.throws(() => parseDriveLinks("x"), /must be an array/);
  assert.throws(() => parseDriveLinks([null]), /must be an object/);
  assert.throws(() => parseDriveLinks(Array.from({ length: 21 }, () => link())), /at most 20/);
  assert.equal(parseDriveLinks(Array.from({ length: 20 }, () => link())).length, 20);
  assert.deepEqual(parseDriveLinks(undefined), []);
});

test("names lose control characters and bidi overrides, are capped and escaped in HTML", () => {
  const [cleaned] = parseDriveLinks([link({ name: "a\r\nb\u0000\u202Egpj\u2066.exe\u200F" })]);
  assert.equal(cleaned.name, "a b gpj.exe");
  assert.equal([...parseDriveLinks([link({ name: "\u{1F4C4}".repeat(500) })])[0].name].length, 120);

  const links = parseDriveLinks([link({ name: `<img src=x onerror=alert(1)> & "q" 'a'`, url: "https://drive.proton.me/urls/A?x=1&y=2#k'" })]);
  const html = placeDriveLinks("<p>Hi</p>", links, { isHtml: true, mode: "compose" });
  assert.ok(!html.includes("<img"), html);
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot; &#39;a&#39;"));
  assert.ok(html.includes('href="https://drive.proton.me/urls/A?x=1&amp;y=2#k&#39;"'));
  const full = placeDriveLinks("<html><body><p>Hi</p></body></html>", links, { isHtml: true, mode: "compose" });
  assert.match(full, /<\/div>\n<\/body><\/html>$/);
  assert.equal(placeDriveLinks(full, links, { isHtml: true, mode: "compose" }), full);
});

test("create_draft writes the block and reports warnings; update_draft never writes it twice", async () => {
  await withServer({}, async ({ ok, body }) => {
    const created = await ok("create_draft", { to: "ann@example.com", subject: "Files", body: "Hi Ann", driveLinks: [link()] });
    const first = await body(created.id);
    assert.equal(first, `Hi Ann\n\n${HEADING}\n- report.pdf\n  ${URL_A}\n  Link expires: 2099-03-01\n  The password for this link will be sent separately.`);
    assert.match(created.driveLinks.note, /not verified/);
    assert.deepEqual(created.driveLinks.warnings, []);

    await ok("update_draft", { draftId: created.id, driveLinks: [link()] });
    assert.equal(await body(created.id), first);

    const open = await ok("update_draft", { draftId: created.id, driveLinks: [link(), link({ url: URL_B, name: undefined, passwordProtected: false })] });
    const second = await body(created.id);
    assert.equal(count(second, HEADING), 1);
    assert.equal(count(second, URL_A), 1);
    assert.ok(second.includes(`- Shared file\n  ${URL_B}`));
    assert.equal(open.driveLinks.warnings.length, 1);
    assert.match(open.driveLinks.warnings[0], /driveLinks\[1\].*no password/);

    // A whole new body, the old one resent with its block, and fragment edits.
    await ok("update_draft", { draftId: created.id, body: second.replace("Hi Ann", "Dear Ann"), driveLinks: [link()] });
    assert.equal(await body(created.id), first.replace("Hi Ann", "Dear Ann"));
    await ok("update_draft", { draftId: created.id, bodyEdits: [{ find: "Dear Ann", replace: "Hello" }], driveLinks: [link()] });
    assert.equal(await body(created.id), first.replace("Hi Ann", "Hello"));

    // Switching to HTML replaces the plain-text block too.
    await ok("update_draft", { draftId: created.id, isHtml: true, driveLinks: [link()] });
    const html = await body(created.id);
    assert.equal(count(html, HEADING), 1);
    assert.equal(count(html, "data-pmb-drive-links"), 1);
  });
});

test("a refused link leaves nothing behind", async () => {
  await withServer({}, async ({ call, ok, body, bundle }) => {
    const refused = await call("create_draft", { to: "ann@example.com", subject: "x", body: "y", driveLinks: [link({ url: "https://evil.com/urls/A" })] });
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, /drive\.proton\.me/);
    assert.equal((await bundle.draftStore.listDrafts()).length, 0);

    const created = await ok("create_draft", { to: "ann@example.com", subject: "x", body: "y" });
    assert.equal(created.driveLinks, undefined);
    const update = await call("update_draft", { draftId: created.id, driveLinks: [link({ expiresAt: "2020-01-01" })] });
    assert.ok(update.isError);
    assert.equal(await body(created.id), "y");
  });
});

for (const isHtml of [false, true]) {
  test(`reply and forward drafts keep the block before the quoted original (${isHtml ? "HTML" : "text"})`, async () => {
    // The original carries a block of its own, as an earlier mail from this server would.
    const earlier = `${HEADING}\n- old.pdf\n  ${URL_B}\n  Link expires: 2099-01-01`;
    const detail = { ...DETAIL, text: earlier, body: earlier, html: `<div data-pmb-drive-links="1"><p>${URL_B}</p></div>` };
    await withServer({ detail }, async ({ ok, body, bundle }) => {
      // A fresh, unchanged index: the thread reply then reads nothing from the (absent) server.
      bundle.localIndexService.getFreshness = async () => ({ storedMessageCount: 1, isStale: false });
      bundle.imapService.getSyncFolderList = () => [];
      bundle.localIndexService.getThreadById = async () => ({ id: "thread-1", messages: [{ primaryEmailId: DETAIL.id, from: DETAIL.from }] });
      for (const [tool, args, marker] of [
        ["create_reply_draft", { emailId: DETAIL.id, body: "Here" }, "wrote:"],
        ["create_thread_reply_draft", { threadId: "thread-1", body: "Here" }, "wrote:"],
        ["create_forward_draft", { emailId: DETAIL.id, to: "bo@example.com", body: "Here" }, "Forwarded message"],
        ["create_forward_draft", { emailId: DETAIL.id, to: "bo@example.com" }, "Forwarded message"],
      ]) {
        const created = await ok(tool, { ...args, isHtml, driveLinks: [link()] });
        const first = await body(created.id);
        assert.ok(first.indexOf(URL_A) >= 0 && first.indexOf(URL_A) < first.indexOf(marker), `${tool}: ${first}`);
        assert.equal(count(first, URL_B), 1, tool);
        await ok("update_draft", { draftId: created.id, driveLinks: [link()] });
        assert.equal(await body(created.id), first, tool);

        // A draft created without links gets the block in the same place on update.
        const bare = await ok(tool, { ...args, isHtml });
        await ok("update_draft", { draftId: bare.id, driveLinks: [link()] });
        assert.equal((await body(bare.id)).replace(/\n+/g, "\n").trim(), first.replace(/\n+/g, "\n").trim(), tool);
      }
    });
  });
}

test("the remote draft copy carries the link", async () => {
  await withServer({ sync: true }, async ({ ok, uploaded }) => {
    const created = await ok("create_draft", { to: "ann@example.com", subject: "x", body: "y", driveLinks: [link({ url: "https://drive.proton.me/urls/ABC#k" })] });
    assert.equal(uploaded.length, 1);
    assert.ok(uploaded[0].includes("https://drive.proton.me/urls/ABC#k"), uploaded[0]);
    await ok("update_draft", { draftId: created.id, driveLinks: [link({ url: "https://drive.proton.me/urls/DEF#k" })] });
    assert.equal(uploaded.length, 2);
    assert.ok(uploaded[1].includes("urls/DEF#k") && !uploaded[1].includes("urls/ABC"), uploaded[1]);
  });
});

test("only the draft tools take driveLinks; send tools refuse the call", async () => {
  const declaring = TOOLS.filter((tool) => tool.inputSchema.properties?.driveLinks).map((tool) => tool.name).sort();
  assert.deepEqual(declaring, ["create_draft", "create_forward_draft", "create_reply_draft", "create_thread_reply_draft", "update_draft"]);
  await withServer({}, async ({ call, ok, sent }) => {
    const draft = await ok("create_draft", { to: "ann@example.com", subject: "x", body: "y" });
    const base = { to: "ann@example.com", subject: "x", body: "y", emailId: DETAIL.id, draftId: draft.id, sendAt: "2099-01-01T00:00:00Z", confirmed: true };
    for (const name of ["send_email", "reply_to_email", "reply_all_email", "forward_email", "send_draft", "schedule_draft"]) {
      const result = await call(name, { ...base, driveLinks: [link()] });
      assert.ok(result.isError, name);
      assert.match(result.content[0].text, /does not take driveLinks/, name);
    }
    assert.equal(sent.length, 0);
  });
});

test("the approval question names the links", async () => {
  await withServer({ approval: "require", detail: DETAIL, answer: "decline" }, async ({ call, asked }) => {
    await call("get_email_by_id", { emailId: BAD_DETAIL.id });
    await call("create_draft", { to: "ann@example.com", subject: "x", body: "y", driveLinks: [link()], syncToRemote: false });
    assert.equal(asked.length, 1);
    assert.ok(asked[0].includes(`Drive links: "${URL_A}"`), asked[0]);
  });
});

test("the audit log keeps the link without its decryption fragment", () => {
  const logged = JSON.stringify(sanitizeAuditValue({ driveLinks: [link()] }));
  assert.ok(logged.includes("urls/ABC123#[redacted]") && !logged.includes("s3cretKey"), logged);
});
