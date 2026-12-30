import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { GrantService } from "../dist/services/grant-service.js";
import { TOOLS } from "../dist/tools/definitions.js";
import { isGatedAction } from "../dist/utils/mail-security.js";
import { needsApproval } from "../dist/utils/approval.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";
import { INJECTION } from "./helpers/injection-samples.mjs";

// attachmentPaths through the real tool handlers: send, reply, forward and the draft tools, the dry run and the approval
// question that show the files, the size policy before anything goes out, and the taint, approval and grant gates.

const ADDRESS = "owner@example.com";
const HOUR = 3_600_000;
const DETAIL = {
  id: "INBOX::1::1::abc", folder: "INBOX", uid: 1, subject: "Hello",
  from: [{ name: "Ann", address: "ann@example.com" }], to: [{ name: "", address: ADDRESS }], cc: [], bcc: [], replyTo: [],
  date: "2026-09-19T10:00:00.000Z", messageId: "<orig@example.com>", references: [],
  body: "original text", text: "original text", attachments: [], isRead: true, isStarred: false, flags: [], labels: [],
};
const BAD_DETAIL = { ...DETAIL, id: "INBOX::2::1::bad", subject: "Invoice", body: INJECTION, text: INJECTION };

async function withServer(options, fn) {
  const { approval, delegation, confirmDestructive = false, answer = "accept", maxAttachmentBytes, attach = true } = options;
  const root = await mkdtemp(join(tmpdir(), "attach-tools-"));
  const dir = join(root, "data");
  const attachDir = join(root, "files");
  await mkdir(dir);
  await mkdir(attachDir);
  const conn = { host: "127.0.0.1", port: 9, secure: false, username: ADDRESS, password: "x" };
  const config = {
    smtp: conn, imap: conn, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: ADDRESS, slug: "owner-example-com", imap: conn, smtp: conn, dataDir: dir }],
    runtime: {
      readOnly: false, allowSend: true, allowRemoteDraftSync: false, allowedActions: ["delete", "trash"], startupSync: false, autoSyncFolder: "INBOX",
      autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive, allowEmptyFolder: true,
      restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0,
      ...(attach ? { allowAttachDir: attachDir } : {}), ...(maxAttachmentBytes ? { maxAttachmentBytes } : {}),
      ...(delegation ? { delegation } : {}), ...(approval ? { approval } : {}),
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const bundle = accountManager.primary();
  const sent = [];
  bundle.smtpService.sendEmail = async (payload) => { sent.push(payload); return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250" }; };
  bundle.imapService.getEmailById = async (id) => ({ ...(String(id).includes("bad") ? BAD_DETAIL : DETAIL) });
  bundle.imapService.getAttachmentForForward = async () => ({ filename: "original.bin", content: Buffer.alloc(2000).toString("base64"), contentType: "application/octet-stream" });
  const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
  const asked = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    asked.push(request.params.message);
    return typeof answer === "function" ? answer(request) : { action: answer };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const grants = new GrantService({ dataDir: dir, smtp: { username: ADDRESS } }, ADDRESS);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const file = async (name, content) => { const path = join(attachDir, name); await writeFile(path, content); return path; };
  try {
    await fn({ call, sent, asked, grants, bundle, dir, attachDir, file });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const text = (result) => result.content[0].text;
const json = (result) => JSON.parse(text(result));
const mail = (extra = {}) => ({ to: "bob@example.com", subject: "Hi", body: "text", ...extra });
const ok = (result) => assert.ok(!result.isError, text(result));
const refused = (result, pattern) => { assert.equal(result.isError, true, text(result)); if (pattern) assert.match(text(result), pattern); };
const b64 = (size) => Buffer.alloc(size, 1).toString("base64");

// ---------------------------------------------------------------- the schemas

test("every tool that takes base64 attachments also takes attachmentPaths, with one shared schema", () => {
  const withAttachments = TOOLS.filter((tool) => "attachments" in (tool.inputSchema.properties ?? {})).map((tool) => tool.name);
  assert.deepEqual(withAttachments.sort(), [
    "create_draft", "create_forward_draft", "create_reply_draft", "create_thread_reply_draft", "forward_email", "reply_all_email", "reply_to_email", "send_email", "update_draft",
  ]);
  for (const name of withAttachments) {
    const property = TOOLS.find((tool) => tool.name === name).inputSchema.properties.attachmentPaths;
    assert.ok(property, `${name} has attachmentPaths`);
    assert.match(property.description, /Proton Drive MCP/);
    assert.match(property.description, /drive_upload/);
  }
  assert.ok(TOOLS.every((tool) => !("attachmentPaths" in (tool.inputSchema.properties ?? {})) || "attachments" in tool.inputSchema.properties));
  // schedule_draft and send_draft take a stored draft: they have no attachment arguments, the files were read when the draft was made.
  assert.ok(!("attachmentPaths" in TOOLS.find((tool) => tool.name === "schedule_draft").inputSchema.properties));
});

// ---------------------------------------------------------------- sending

test("send_email attaches a file read from the allowed folder", async () => {
  await withServer({}, async ({ call, sent, file }) => {
    const path = await file("report.pdf", "pdf-bytes");
    ok(await call("send_email", mail({ attachmentPaths: ["report.pdf"] })));
    assert.equal(sent.length, 1);
    const [attachment] = sent[0].attachments;
    assert.equal(attachment.filename, "report.pdf");
    assert.equal(attachment.contentType, "application/pdf");
    assert.equal(Buffer.from(attachment.content, "base64").toString(), "pdf-bytes");
    assert.ok(attachment.sourcePath.endsWith("report.pdf"));
    assert.ok(path.length > 0);
  });
});

test("reply, reply-all and forward take attachmentPaths too, and forward counts the original's attachments in the limit", async () => {
  await withServer({}, async ({ call, sent, file }) => {
    await file("a.txt", "a");
    for (const [name, args] of [["reply_to_email", { emailId: DETAIL.id }], ["reply_all_email", { emailId: DETAIL.id }], ["forward_email", { emailId: DETAIL.id, to: "bob@example.com" }]]) {
      ok(await call(name, { ...args, body: "hi", attachmentPaths: ["a.txt"] }));
    }
    assert.equal(sent.length, 3);
    for (const payload of sent) assert.ok(payload.attachments.some((entry) => entry.filename === "a.txt"), JSON.stringify(payload.attachments.map((entry) => entry.filename)));
  });
  await withServer({ maxAttachmentBytes: 2500 }, async ({ call, sent, file, bundle }) => {
    await file("b.bin", Buffer.alloc(1000));
    bundle.imapService.getEmailById = async () => ({ ...DETAIL, attachments: [{ id: "att1", filename: "original.bin" }] });
    refused(await call("forward_email", { emailId: DETAIL.id, to: "bob@example.com", attachmentPaths: ["b.bin"] }), /total 0\.0 MB|The attachments total/);
    assert.equal(sent.length, 0, "nothing was sent");
  });
});

test("without PROTONMAIL_ALLOW_ATTACH_DIR the call fails naming the setting, and nothing is sent", async () => {
  await withServer({ attach: false }, async ({ call, sent }) => {
    refused(await call("send_email", mail({ attachmentPaths: ["a.txt"] })), /PROTONMAIL_ALLOW_ATTACH_DIR/);
    assert.equal(sent.length, 0);
    ok(await call("send_email", mail()));
  });
});

test("a path outside the allowed folder is refused before anything is sent", async () => {
  await withServer({}, async ({ call, sent, dir }) => {
    await writeFile(join(dir, "secret.txt"), "secret");
    refused(await call("send_email", mail({ attachmentPaths: [join(dir, "secret.txt")] })), /outside PROTONMAIL_ALLOW_ATTACH_DIR/);
    refused(await call("send_email", mail({ attachmentPaths: ["../data/secret.txt"] })), /outside PROTONMAIL_ALLOW_ATTACH_DIR/);
    assert.equal(sent.length, 0);
  });
});

// ---------------------------------------------------------------- the size policy

test("over the limit: refused with the recipe, before anything is sent, queued or saved", async () => {
  await withServer({ maxAttachmentBytes: 1000 }, async ({ call, sent, file, bundle }) => {
    await file("big.zip", Buffer.alloc(1500));
    const result = await call("send_email", mail({ attachmentPaths: ["big.zip"] }));
    refused(result, /big\.zip/);
    for (const pattern of [/total/, /limit/, /Proton Drive MCP/, /drive_upload/, /drive_share_set_url/, /password and an expiration/, /different channel/]) assert.match(text(result), pattern);
    // base64 attachments are held to the same limit
    refused(await call("send_email", mail({ attachments: [{ filename: "x.bin", content: b64(1500) }] })), /x\.bin/);
    // and so is the draft route: nothing is stored
    refused(await call("create_draft", mail({ attachmentPaths: ["big.zip"] })), /Proton Drive MCP/);
    refused(await call("create_draft", mail({ attachments: [{ filename: "x.bin", content: b64(1500) }] })), /Proton Drive MCP/);
    assert.equal(sent.length, 0);
    assert.deepEqual(await bundle.draftStore.listDrafts(), []);
    assert.deepEqual(await bundle.deliveryQueueService.list(), []);
  });
});

test("send_draft and schedule_draft hold a stored draft to the limit as it is now", async () => {
  await withServer({ maxAttachmentBytes: 1000 }, async ({ call, sent, bundle }) => {
    const draft = await bundle.draftStore.createDraft({ mode: "compose", to: ["bob@example.com"], cc: [], bcc: [], subject: "S", body: "b", attachments: [{ filename: "old.bin", content: b64(1500) }] });
    refused(await call("send_draft", { draftId: draft.id }), /Proton Drive MCP/);
    refused(await call("schedule_draft", { draftId: draft.id, sendAt: new Date(Date.now() + HOUR).toISOString() }), /Proton Drive MCP/);
    assert.equal(sent.length, 0);
  });
});

// ---------------------------------------------------------------- dry run and the approval question

test("dryRun lists the files by name, size and resolved path, and sends nothing", async () => {
  await withServer({}, async ({ call, sent, file, attachDir }) => {
    await file("report.pdf", "twelve bytes");
    const result = await call("send_email", mail({ attachmentPaths: ["report.pdf"], dryRun: true }));
    ok(result);
    const [attachment] = json(result).message.attachments;
    assert.equal(attachment.filename, "report.pdf");
    assert.equal(attachment.size, 12);
    assert.equal(attachment.content, "", "the bytes are not echoed");
    assert.ok(attachment.sourcePath.endsWith("report.pdf") && attachment.sourcePath.includes("files"), attachment.sourcePath);
    assert.ok(attachDir.length > 0);
    assert.equal(sent.length, 0);
  });
});

test("with approval the person is shown every file's real path and size, and a no sends nothing", async () => {
  await withServer({ approval: "require", answer: "decline" }, async ({ call, sent, asked, file }) => {
    await file("one.pdf", "12345");
    await file("two.txt", "1234567");
    refused(await call("send_email", mail({ attachmentPaths: ["one.pdf", { path: "two.txt", filename: "renamed.txt" }] })), /Not approved/);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Files from this computer: 2, 12 bytes in total/);
    assert.match(asked[0], /File: ".*one\.pdf" sent as "one\.pdf", 5 bytes/);
    assert.match(asked[0], /File: ".*two\.txt" sent as "renamed\.txt", 7 bytes/);
    assert.equal(sent.length, 0);
  });
  await withServer({ approval: "require", answer: "accept" }, async ({ call, sent, asked, file }) => {
    await file("one.pdf", "12345");
    ok(await call("send_email", mail({ attachmentPaths: ["one.pdf"] })));
    assert.equal(asked.length, 1);
    assert.equal(sent.length, 1);
  });
});

test("the question is not put to the person when the files cannot be attached anyway", async () => {
  await withServer({ approval: "require", answer: "accept" }, async ({ call, sent, asked, dir }) => {
    await writeFile(join(dir, "secret.txt"), "x");
    const result = await call("send_email", mail({ attachmentPaths: [join(dir, "secret.txt")] }));
    refused(result, /would be refused, so the user was not asked/);
    assert.match(text(result), /outside PROTONMAIL_ALLOW_ATTACH_DIR/);
    assert.deepEqual(asked, []);
    assert.equal(sent.length, 0);
  });
});

test("a path with control or bidi characters is shown on one line, cleaned", async () => {
  await withServer({ approval: "require", answer: "decline" }, async ({ call, asked, file }) => {
    await file("a\u202etxt.pdf", "x");
    await call("send_email", mail({ attachmentPaths: ["a\u202etxt.pdf"] }));
    assert.equal(asked.length, 1);
    assert.ok(!/[\u202e]/.test(asked[0]));
  });
});

// ---------------------------------------------------------------- taint, approval and grants

test("after a high-risk message was read, the draft tools ask before reading files from disk, and only for those calls", async () => {
  await withServer({}, async ({ call, file, bundle }) => {
    await file("a.txt", "x");
    assert.equal(json(await call("get_email_by_id", { emailId: BAD_DETAIL.id })).risk?.level, "high");
    refused(await call("create_draft", mail()), /looks like an attempt to steer an AI/);
    ok(await call("create_draft", mail({ confirmed: true })));
    const blocked = await call("create_draft", mail({ attachmentPaths: ["a.txt"] }));
    refused(blocked, /looks like an attempt to steer an AI/);
    assert.equal((await bundle.draftStore.listDrafts()).length, 1, "the file draft was not made");
    refused(await call("send_email", mail({ attachmentPaths: ["a.txt"] })), /looks like an attempt to steer an AI/);
    ok(await call("create_draft", mail({ attachmentPaths: ["a.txt"], confirmed: true })));
  });
});

test("which calls the gates treat as file reads", () => {
  const declared = (name) => new Set(Object.keys(TOOLS.find((tool) => tool.name === name).inputSchema.properties));
  for (const name of ["create_draft", "update_draft", "create_reply_draft", "create_forward_draft", "create_thread_reply_draft"]) {
    assert.equal(isGatedAction(name, { attachmentPaths: ["a"] }, declared(name)), true, name);
    assert.equal(isGatedAction(name, { attachmentPaths: [] }, declared(name)), false, name);
    assert.equal(isGatedAction(name, { attachments: [{ filename: "a", content: "b" }] }, declared(name)), false, name);
    assert.equal(needsApproval(name, { attachmentPaths: ["a"] }, declared(name)), true, name);
    assert.equal(needsApproval(name, {}, declared(name)), false, name);
  }
});

test("with approval on, creating a draft from files asks with the paths, and a plain draft does not", async () => {
  await withServer({ approval: "require", answer: "decline" }, async ({ call, asked, file, bundle }) => {
    await file("a.txt", "abc");
    ok(await call("create_draft", mail()));
    assert.deepEqual(asked, []);
    refused(await call("create_draft", mail({ attachmentPaths: ["a.txt"] })), /Not approved/);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Approve create_draft\?/);
    assert.match(asked[0], /File: ".*a\.txt" sent as "a\.txt", 3 bytes/);
    assert.equal((await bundle.draftStore.listDrafts()).length, 1);
  });
});

test("a delegation grant does not stand in for the person when files from disk are attached", async () => {
  await withServer({ delegation: "on", approval: "require", answer: "decline", confirmDestructive: true }, async ({ call, sent, asked, grants, file }) => {
    await grants.createGrant({ tools: ["send_email", "send_draft"], recipients: ["bob@example.com"], maxUses: 5, expiresAt: new Date(Date.now() + HOUR) });
    await file("a.txt", "abc");
    ok(await call("send_email", mail()));
    assert.deepEqual(asked, [], "a covered send goes out under the grant");
    refused(await call("send_email", mail({ attachmentPaths: ["a.txt"] })), /Not approved/);
    assert.equal(asked.length, 1, "the person is asked about the file");
    assert.equal(sent.length, 1);
  });
});

// ---------------------------------------------------------------- drafts

test("a draft keeps the files it was made from; its listing shows name, size and path, and send_draft's question shows them", async () => {
  await withServer({ approval: "require", answer: "accept" }, async ({ call, sent, asked, file }) => {
    await file("a.txt", "abc");
    const created = json(await call("create_draft", mail({ attachmentPaths: ["a.txt"] })));
    assert.equal(created.attachments[0].size, 3);
    assert.equal(created.attachments[0].content, "");
    assert.ok(created.attachments[0].sourcePath.endsWith("a.txt"));
    asked.length = 0;
    ok(await call("send_draft", { draftId: created.id }));
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Attachments: 1, 3 bytes in total/);
    assert.match(asked[0], /Attachment: "a\.txt", 3 bytes, read from this computer: ".*a\.txt"/);
    assert.equal(Buffer.from(sent[0].attachments[0].content, "base64").toString(), "abc");
  });
});

test("update_draft adds files to the draft's attachments, replaces a file attached again, and attachments replaces the list", async () => {
  await withServer({}, async ({ call, file, bundle }) => {
    await file("a.txt", "first");
    await file("b.txt", "bee");
    const created = json(await call("create_draft", mail({ attachmentPaths: ["a.txt"], attachments: [{ filename: "inline.txt", content: Buffer.from("i").toString("base64") }] })));
    const names = async () => (await bundle.draftStore.getDraft(created.id)).attachments.map((entry) => entry.filename);
    assert.deepEqual(await names(), ["inline.txt", "a.txt"]);
    ok(await call("update_draft", { draftId: created.id, attachmentPaths: ["b.txt"] }));
    assert.deepEqual(await names(), ["inline.txt", "a.txt", "b.txt"], "added, nothing lost");
    await file("a.txt", "second");
    ok(await call("update_draft", { draftId: created.id, attachmentPaths: ["a.txt"] }));
    const draft = await bundle.draftStore.getDraft(created.id);
    assert.deepEqual(draft.attachments.map((entry) => entry.filename).sort(), ["a.txt", "b.txt", "inline.txt"], "no duplicate");
    assert.equal(Buffer.from(draft.attachments.find((entry) => entry.filename === "a.txt").content, "base64").toString(), "second");
    ok(await call("update_draft", { draftId: created.id, attachments: [] }));
    assert.deepEqual(await names(), [], "attachments: [] still clears");
  });
});

test("the reply, forward and thread-reply draft tools read files too", async () => {
  await withServer({}, async ({ call, file, bundle }) => {
    await file("a.txt", "abc");
    const reply = json(await call("create_reply_draft", { emailId: DETAIL.id, body: "hi", attachmentPaths: ["a.txt"] }));
    assert.equal(reply.attachments[0].filename, "a.txt");
    const forward = json(await call("create_forward_draft", { emailId: DETAIL.id, to: "bob@example.com", attachmentPaths: ["a.txt"] }));
    assert.ok(forward.attachments.some((entry) => entry.filename === "a.txt"));
    assert.equal((await bundle.draftStore.listDrafts()).length, 2);
  });
});

test("a grant does not cover send_draft of a draft that holds files from disk", async () => {
  // The person agrees to the draft being made, and declines the send: so the grant is the only thing that could let it through.
  const answer = (request) => ({ action: request.params.message.includes("create_draft") ? "accept" : "decline" });
  await withServer({ delegation: "on", approval: "require", answer, confirmDestructive: true }, async ({ call, sent, asked, grants, file }) => {
    await grants.createGrant({ tools: ["send_draft"], recipients: ["bob@example.com"], maxUses: 5, expiresAt: new Date(Date.now() + HOUR) });
    const plain = json(await call("create_draft", mail()));
    ok(await call("send_draft", { draftId: plain.id }));
    assert.deepEqual(asked, [], "a plain draft goes out under the grant without asking");
    await file("a.txt", "abc");
    const withFile = json(await call("create_draft", mail({ attachmentPaths: ["a.txt"] })));
    asked.length = 0;
    refused(await call("send_draft", { draftId: withFile.id }), /Not approved/);
    assert.equal(asked.length, 1, "the person is asked, the grant does not stand in");
    assert.equal(sent.length, 1);
  });
});

// ---------------------------------------------------------------- audit

test("the audit log keeps the paths asked for, never a file's content", async () => {
  await withServer({}, async ({ call, file, bundle }) => {
    await file("a.txt", "SECRET-CONTENT");
    ok(await call("send_email", mail({ attachmentPaths: ["a.txt"] })));
    const logged = JSON.stringify(await bundle.auditService.list(10));
    assert.ok(logged.includes("a.txt"), "the path is recorded");
    assert.ok(!logged.includes("SECRET-CONTENT"));
    assert.ok(!logged.includes(Buffer.from("SECRET-CONTENT").toString("base64")));
  });
});

test("send_draft accepts legacy unpadded base64 while new input still requires padding", async () => {
  await withServer({ maxAttachmentBytes: 5 }, async ({ call, sent, bundle }) => {
    const attachments = [{ filename: "old.txt", content: "SGVsbG8" }];
    refused(await call("create_draft", mail({ attachments })), /base64/i);
    const draft = await bundle.draftStore.createDraft({ ...mail({ attachments }), mode: "compose", to: ["bob@example.com"], cc: [], bcc: [] });
    ok(await call("send_draft", { draftId: draft.id }));
    assert.equal(Buffer.from(sent[0].attachments[0].content, "base64").toString(), "Hello");
  });
});

// ---------------------------------------------------------------- the Drive handoff plan of an over-limit refusal

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const ACTIONS = ["ask_user", "check_not_shared", "create_folder", "upload", "create_link", "read_link", "draft_link", "send_password_separately"];
const handoff = (result, name) => {
  refused(result);
  assert.ok(result.structuredContent?.driveHandoff, `${name}: ${text(result)}`);
  const plan = result.structuredContent.driveHandoff;
  assert.deepEqual(JSON.parse(result.content[1].text), { driveHandoff: plan }, "clients that read only the text get the plan too");
  assert.equal(result.structuredContent.error, text(result));
  assert.deepEqual(plan.steps.map((step) => step.action), ACTIONS);
  return plan;
};

test("over the limit: every send, reply, forward and draft tool answers with a Drive handoff plan and nothing goes out", async () => {
  await withServer({ maxAttachmentBytes: 1000 }, async ({ call, sent, file, bundle }) => {
    const content = Buffer.alloc(1500, 7);
    await file("big.zip", content);
    const paths = { attachmentPaths: ["big.zip"] };
    const emailId = DETAIL.id;
    for (const [name, args] of [
      ["send_email", mail(paths)], ["create_draft", mail(paths)],
      ["reply_to_email", { emailId, body: "b", ...paths }], ["reply_all_email", { emailId, body: "b", ...paths }],
      ["create_reply_draft", { emailId, body: "b", ...paths }], ["create_thread_reply_draft", { threadId: emailId, body: "b", ...paths }],
      ["forward_email", { emailId, to: "bob@example.com", includeAttachments: false, ...paths }],
    ]) {
      if (name === "create_thread_reply_draft") {
        bundle.imapService.getSyncFolderList = () => [];
        bundle.localIndexService.getFreshness = async () => ({ storedMessageCount: 1, isStale: false });
        bundle.localIndexService.getThreadById = async () => ({ id: emailId, messages: [{ primaryEmailId: emailId, emailId, from: DETAIL.from, to: DETAIL.to, date: DETAIL.date }] });
      }
      const plan = handoff(await call(name, args), name);
      assert.equal(plan.files.length, 1, name);
      assert.ok(plan.files[0].path.endsWith("big.zip"), name);
      assert.deepEqual({ ...plan.files[0], path: undefined }, { path: undefined, name: "big.zip", bytes: 1500, sha256: sha256(content) }, name);
      assert.equal(plan.totalBytes, 1500);
      assert.equal(plan.limitBytes, 1000);
      assert.match(plan.destinationFolder, /^\/my-files\/Mail\/\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/);
    }
    bundle.imapService.getEmailById = async () => ({ ...DETAIL, attachments: [{ id: "a1", filename: "original.bin" }] });
    for (const name of ["forward_email", "create_forward_draft"]) {
      const plan = handoff(await call(name, { emailId, to: "bob@example.com" }));
      assert.equal(plan.totalBytes, 2000, name);
      assert.ok(plan.files.every((entry) => entry.path === undefined && /^[0-9a-f]{64}$/.test(entry.sha256)), name);
    }
    assert.equal(sent.length, 0);
    assert.deepEqual(await bundle.draftStore.listDrafts(), []);
    assert.deepEqual(await bundle.deliveryQueueService.list(), []);
    const stored = await bundle.draftStore.createDraft({ mode: "compose", to: ["bob@example.com"], cc: [], bcc: [], subject: "S", body: "b", attachments: [{ filename: "old.bin", content: b64(1500) }] });
    for (const [name, args] of [["send_draft", { draftId: stored.id }], ["schedule_draft", { draftId: stored.id, sendAt: new Date(Date.now() + HOUR).toISOString() }]]) {
      assert.equal(handoff(await call(name, args)).files[0].name, "old.bin", name);
    }
    assert.equal(sent.length, 0);
  });
});

test("with approval the over-limit refusal still carries the plan, without reading the files", async () => {
  await withServer({ approval: "require", maxAttachmentBytes: 1000 }, async ({ call, sent, asked, file }) => {
    await file("big.zip", Buffer.alloc(1500));
    const plan = handoff(await call("send_email", mail({ attachmentPaths: ["big.zip"] })));
    assert.ok(plan.files[0].path.endsWith("big.zip"));
    assert.equal(plan.files[0].sha256, undefined);
    assert.deepEqual(asked, []);
    assert.equal(sent.length, 0);
  });
});

test("a file the guards reject gets no plan", async () => {
  await withServer({ maxAttachmentBytes: 1000 }, async ({ call, file, dir }) => {
    await file("big.zip", Buffer.alloc(1500));
    await writeFile(join(dir, "secret.txt"), "x");
    const result = await call("send_email", mail({ attachmentPaths: ["big.zip", join(dir, "secret.txt")] }));
    refused(result, /outside PROTONMAIL_ALLOW_ATTACH_DIR/);
    assert.equal(result.structuredContent, undefined);
  });
});
