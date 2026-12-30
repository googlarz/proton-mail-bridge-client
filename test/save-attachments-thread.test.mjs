import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { SimpleIMAPService, datedAttachmentName } from "../dist/services/simple-imap-service.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

// What a save returns (absolute path, bytes, sha256) and saving the attachments of a whole thread or list of messages into one folder
// under <yyyy-mm-dd>_<sender>_<file>, without ever replacing a file, through the same download-directory guards.

const ADDRESS = "owner@example.com";
const sha = (value) => createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------- the dated name

test("datedAttachmentName: the day (UTC), the sender up to the @, then the file, all made safe", () => {
  assert.equal(datedAttachmentName("2026-03-04T23:30:00.000Z", "Ann.Lee+billing@example.com", "Invoice March.pdf"), "2026-03-04_Ann.Lee+billing_Invoice March.pdf");
  assert.equal(datedAttachmentName(new Date("2026-12-31T00:00:00Z"), "bob@example.com", "a.txt"), "2026-12-31_bob_a.txt");
  assert.equal(datedAttachmentName(undefined, undefined, "a.txt"), "undated_unknown_a.txt");
  assert.equal(datedAttachmentName("not a date", "", "a.txt"), "undated_unknown_a.txt");
  // A sender and a file name come from mail: no separators, no traversal, no control characters.
  const hostile = datedAttachmentName("2026-01-02T00:00:00Z", "../../etc/pass\\wd\u0000@evil.example", "..\\..\\x/exe.txt");
  assert.ok(!/[\\/\u0000]/.test(hostile), hostile);
  assert.ok(hostile.startsWith("2026-01-02_"));
  assert.ok(Buffer.byteLength(datedAttachmentName("2026-01-02T00:00:00Z", "x".repeat(500) + "@a.b", "f".repeat(400) + ".pdf")) <= 255);
});

// ---------------------------------------------------------------- the service

function serviceConfig(dataDir, allowFileDownloadDir) {
  return {
    smtp: { host: "127.0.0.1", port: 1025, secure: false, username: ADDRESS, password: "x" },
    imap: { host: "127.0.0.1", port: 1143, secure: false, username: ADDRESS, password: "x" },
    dataDir, debug: false,
    runtime: allowFileDownloadDir ? { allowFileDownloadDir } : {},
  };
}

async function withDirs(fn) {
  // The real path: a save reports where the file really is (macOS /var is a link to /private/var).
  const root = await realpath(await mkdtemp(join(tmpdir(), "save-attachments-")));
  try {
    await fn({ root, dataDir: join(root, "data"), downloads: join(root, "downloads") });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// The service with the mail itself stubbed: each id has a date, a sender and attachments.
function stubbedService(config, messages) {
  const service = new SimpleIMAPService(config);
  service.getParsedMailDetail = async (id) => ({ detail: { date: messages[id].date, from: [{ address: messages[id].from }] }, parsed: { id } });
  service.mapParsedAttachmentsWithContent = (parsed) => messages[parsed.id].attachments.map((entry, index) => ({ id: `${parsed.id}-${index}`, size: entry.content.length, ...entry, content: Buffer.from(entry.content) }));
  return service;
}

test("a save returns the absolute path, the byte count and the sha256 of what was written", async () => {
  await withDirs(async ({ dataDir, downloads }) => {
    const service = new SimpleIMAPService(serviceConfig(dataDir, downloads));
    const attachment = { id: "a1", filename: "report.pdf", content: Buffer.from("pdf-bytes") };
    // by default (no path) and into a path given
    for (const outputPath of [undefined, join(downloads, "chosen", "out.pdf"), "relative/out.pdf"]) {
      const result = await service.writeAttachmentToPath("INBOX::1::2", attachment, outputPath);
      assert.ok(isAbsolute(result.outputPath), result.outputPath);
      assert.equal(result.bytes, 9);
      assert.equal(result.sha256, sha("pdf-bytes"));
      assert.equal(await readFile(result.outputPath, "utf8"), "pdf-bytes");
    }
  });
});

test("saving several messages flat: dated names, one folder, nothing replaced", async () => {
  await withDirs(async ({ dataDir, downloads }) => {
    const messages = {
      "INBOX::1": { date: "2026-03-04T10:00:00Z", from: "ann@example.com", attachments: [{ filename: "contract.pdf", content: "v1" }, { filename: "notes.txt", content: "n" }] },
      "INBOX::2": { date: "2026-03-04T15:00:00Z", from: "ann@example.com", attachments: [{ filename: "contract.pdf", content: "v2" }] },
      "INBOX::3": { date: "2026-03-05T09:00:00Z", from: "bob.smith@example.com", attachments: [{ filename: "contract.pdf", content: "v3" }] },
    };
    const service = stubbedService(serviceConfig(dataDir, downloads), messages);
    const folder = join(downloads, "thread-x");
    await mkdir(folder, { recursive: true });
    // A file from an earlier save is never overwritten.
    await writeFile(join(folder, "2026-03-04_ann_notes.txt"), "OLD");
    const results = [];
    for (const emailId of Object.keys(messages)) results.push(await service.saveAttachments({ emailId, outputPath: folder, datedNames: { defaultName: "x" } }));
    const names = (await readdir(folder)).sort();
    assert.deepEqual(names, [
      "2026-03-04_ann_contract (1).pdf", "2026-03-04_ann_contract.pdf", "2026-03-04_ann_notes (1).txt", "2026-03-04_ann_notes.txt", "2026-03-05_bob.smith_contract.pdf",
    ]);
    assert.equal(await readFile(join(folder, "2026-03-04_ann_notes.txt"), "utf8"), "OLD");
    assert.equal(await readFile(join(folder, "2026-03-04_ann_contract.pdf"), "utf8"), "v1");
    assert.equal(await readFile(join(folder, "2026-03-04_ann_contract (1).pdf"), "utf8"), "v2");
    const first = results[0].saved.find((entry) => entry.attachment.filename === "contract.pdf");
    assert.equal(first.sha256, sha("v1"));
    assert.equal(first.bytes, 2);
    assert.equal(dirname(first.outputPath), folder);
  });
});

test("a batch save without a path goes to a folder under the download directory, never the data directory", async () => {
  await withDirs(async ({ dataDir, downloads }) => {
    const messages = { "INBOX::1": { date: "2026-03-04T10:00:00Z", from: "ann@example.com", attachments: [{ filename: "a.txt", content: "a" }] } };
    const service = stubbedService(serviceConfig(dataDir, downloads), messages);
    const result = await service.saveAttachments({ emailId: "INBOX::1", datedNames: { defaultName: "thread-abc" } });
    assert.equal(result.saved[0].outputPath, join(downloads, "thread-abc", "2026-03-04_ann_a.txt"));
    assert.deepEqual(await readdir(dataDir).catch(() => []), [].concat(await readdir(dataDir).catch(() => [])).filter((name) => name !== "attachments"));
  });
});

test("a batch folder that leaves the download directory is refused, through a link or a plain path", async (t) => {
  await withDirs(async ({ root, dataDir, downloads }) => {
    const messages = { "INBOX::1": { date: "2026-03-04T10:00:00Z", from: "ann@example.com", attachments: [{ filename: "a.txt", content: "a" }] } };
    const service = stubbedService(serviceConfig(dataDir, downloads), messages);
    await mkdir(downloads, { recursive: true });
    await mkdir(join(root, "outside"));
    await assert.rejects(service.saveAttachments({ emailId: "INBOX::1", outputPath: join(root, "outside"), datedNames: { defaultName: "x" } }), /escapes the allowed directory/);
    await assert.rejects(service.saveAttachments({ emailId: "INBOX::1", outputPath: "../outside", datedNames: { defaultName: "x" } }), /escapes the allowed directory/);
    try {
      await symlink(join(root, "outside"), join(downloads, "link"), "dir");
    } catch {
      return t.skip("symlinks need privileges here");
    }
    await assert.rejects(service.saveAttachments({ emailId: "INBOX::1", outputPath: join(downloads, "link"), datedNames: { defaultName: "x" } }), /escapes the allowed directory/);
    assert.deepEqual(await readdir(join(root, "outside")), []);
  });
});

// ---------------------------------------------------------------- the tools

const THREAD = {
  id: "imap:thr1", subject: "Contract", messageCount: 3, unreadCount: 0, participants: [], normalizedLabels: [],
  messageIds: ["m1", "m2", "m3"],
  messages: [
    { id: "INBOX::3", primaryEmailId: "INBOX::3", date: "2026-03-05T09:00:00Z", hasAttachments: true },
    { id: "INBOX::1", primaryEmailId: "INBOX::1", date: "2026-03-04T10:00:00Z", hasAttachments: true },
    { id: "INBOX::2", primaryEmailId: "INBOX::2", date: "2026-03-04T12:00:00Z", hasAttachments: false },
  ],
};

async function withServer(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "save-attachments-tools-")));
  const dir = join(root, "data");
  const downloads = join(root, "downloads");
  await mkdir(dir);
  const conn = { host: "127.0.0.1", port: 9, secure: false, username: ADDRESS, password: "x" };
  const config = {
    smtp: conn, imap: conn, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: ADDRESS, slug: "owner-example-com", imap: conn, smtp: conn, dataDir: dir }],
    runtime: {
      readOnly: false, allowSend: true, allowRemoteDraftSync: false, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false,
      autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false, allowEmptyFolder: false,
      restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0, allowFileDownloadDir: downloads,
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const bundle = accountManager.primary();
  const messages = {
    "INBOX::1": { date: "2026-03-04T10:00:00Z", from: "ann@example.com", attachments: [{ filename: "contract.pdf", content: "v1" }] },
    "INBOX::2": { date: "2026-03-04T12:00:00Z", from: "ann@example.com", attachments: [{ filename: "skip.txt", content: "s" }] },
    "INBOX::3": { date: "2026-03-05T09:00:00Z", from: "bob@example.com", attachments: [{ filename: "contract.pdf", content: "v3" }, { filename: "logo.png", content: "png" }] },
  };
  bundle.imapService.getParsedMailDetail = async (id) => ({ detail: { date: messages[id].date, from: [{ address: messages[id].from }] }, parsed: { id } });
  bundle.imapService.mapParsedAttachmentsWithContent = (parsed) => messages[parsed.id].attachments.map((entry, index) => ({ id: `${parsed.id}-${index}`, size: entry.content.length, ...entry, content: Buffer.from(entry.content) }));
  bundle.imapService.getParsedAttachment = async (_id, attachmentId) => ({ id: attachmentId, filename: "single.pdf", content: Buffer.from("single") });
  bundle.imapService.getAttachmentContent = async () => ({ emailId: "INBOX::1", base64: Buffer.from("single").toString("base64"), attachment: { filename: "single.pdf" } });
  bundle.localIndexService.getThreadById = async () => THREAD;
  bundle.localIndexService.getFreshness = async () => ({ storedMessageCount: 3, isStale: false });
  // A checkpoint for each folder, and no reachable Bridge: the probe fails, which never blocks serving the index.
  bundle.localIndexService.getSyncCheckpointMap = async () => ({ INBOX: { uidNext: 1, total: 1 }, Sent: { uidNext: 1, total: 1 } });
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  try {
    await fn({ call, downloads, dir });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const json = (result) => JSON.parse(result.content[0].text);

test("save_attachments with a threadId saves every message's attachments into one folder, oldest first, with dated names", async () => {
  await withServer(async ({ call, downloads }) => {
    const result = await call("save_attachments", { threadId: "imap:thr1" });
    assert.ok(!result.isError, result.content[0].text);
    const body = json(result);
    assert.equal(body.threadId, "imap:thr1");
    assert.equal(body.messages, 2, "only the messages that have attachments");
    const folder = join(downloads, "thread-imap_thr1");
    assert.equal(body.folder, folder);
    assert.deepEqual((await readdir(folder)).sort(), ["2026-03-04_ann_contract.pdf", "2026-03-05_bob_contract.pdf", "2026-03-05_bob_logo.png"]);
    for (const entry of body.saved) {
      assert.ok(isAbsolute(entry.outputPath));
      assert.equal(entry.sha256, sha(await readFile(entry.outputPath)));
      assert.equal(entry.bytes, (await readFile(entry.outputPath)).length);
      assert.ok(["INBOX::1", "INBOX::3"].includes(entry.emailId));
    }
    // Running it again never replaces the files: the second run's copies get a number.
    await call("save_attachments", { threadId: "imap:thr1" });
    assert.equal((await readdir(folder)).length, 6);
  });
});

test("save_attachments with emailIds, an outputPath and filters; and the choices it refuses", async () => {
  await withServer(async ({ call, downloads }) => {
    const result = await call("save_attachments", { emailIds: ["INBOX::1", "INBOX::3", "INBOX::1"], outputPath: "contracts", filenameContains: "contract" });
    assert.ok(!result.isError, result.content[0].text);
    const body = json(result);
    assert.equal(body.messages, 2, "a repeated id counts once");
    assert.equal(body.skipped, 1, "logo.png did not match");
    assert.deepEqual((await readdir(join(downloads, "contracts"))).sort(), ["2026-03-04_ann_contract.pdf", "2026-03-05_bob_contract.pdf"]);

    const both = await call("save_attachments", { emailId: "INBOX::1", threadId: "imap:thr1" });
    assert.equal(both.isError, true);
    assert.match(both.content[0].text, /exactly one of emailId, emailIds or threadId/);
    const none = await call("save_attachments", {});
    assert.equal(none.isError, true);
    assert.match(none.content[0].text, /emailId must be a non-empty string/);
    const many = await call("save_attachments", { emailIds: Array.from({ length: 51 }, (_, i) => `INBOX::${i + 100}`) });
    assert.equal(many.isError, true);
    assert.match(many.content[0].text, /at most 50/);
  });
});

test("batch saves keep the download-directory guards", async () => {
  await withServer(async ({ call, dir }) => {
    for (const outputPath of [join(dir, "stolen"), "../stolen"]) {
      const result = await call("save_attachments", { threadId: "imap:thr1", outputPath });
      assert.equal(result.isError, true, outputPath);
      assert.match(result.content[0].text, /escapes the allowed directory/);
    }
    // Only the refused calls' own audit record (and the account marker it comes with) is new.
    assert.deepEqual((await readdir(dir).catch(() => [])).filter((name) => !/^(audit\.|account\.json$)/.test(name)), []);
  });
});

test("one email id still saves as before, now with bytes and sha256 on each saved file", async () => {
  await withServer(async ({ call, downloads }) => {
    const result = await call("save_attachments", { emailId: "INBOX::1", outputPath: "single/" });
    const body = json(result);
    assert.equal(body.emailId, "INBOX::1");
    assert.deepEqual(Object.keys(body).sort(), ["emailId", "failed", "saved", "skipped"]);
    assert.equal(body.saved[0].outputPath, join(downloads, "single", "contract.pdf"), "the plain file name, as before");
    assert.equal(body.saved[0].bytes, 2);
    assert.equal(body.saved[0].sha256, sha("v1"));
  });
});

test("save_attachment and get_attachment_content saveTo report the absolute path, bytes and sha256", async () => {
  await withServer(async ({ call, downloads }) => {
    const saved = json(await call("save_attachment", { emailId: "INBOX::1", attachmentId: "x", saveTo: "one/" }));
    assert.equal(saved.outputPath, join(downloads, "one", "single.pdf"));
    assert.equal(saved.bytes, 6);
    assert.equal(saved.sha256, sha("single"));
    const viaContent = json(await call("get_attachment_content", { emailId: "INBOX::1", attachmentId: "x", saveTo: "two/" }));
    assert.equal(viaContent.saved, true);
    assert.equal(viaContent.path, join(downloads, "two", "single.pdf"));
    assert.equal(viaContent.bytes, 6);
    assert.equal(viaContent.sha256, sha("single"));
  });
});
