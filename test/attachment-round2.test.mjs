import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { TOOLS } from "../dist/tools/definitions.js";
import { applyApprovalPolicy } from "../dist/utils/approval.js";
import { assertAttachmentBudget, driveRecipe } from "../dist/utils/attachment-files.js";
import { parseDriveFolderEnv } from "../dist/config-env.js";
import { detectDriveMcp, driveMcpLine } from "../dist/utils/drive-mcp-detect.js";
import { chooseAttachmentsFolder, setupAttachmentsFolder, suggestFolders, validateAttachmentsFolder } from "../dist/scripts/attachments-folder.js";
import { runSetupAttachments, COMMAND_SPECS } from "../dist/cli.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

// Review round 2: the approval question never hides a file name or asks about files it could not check, the budget does not
// count a replaced copy twice, get_draft does not hand back the bytes of files from disk, the Drive recipe asks the user first,
// the Drive MCP check is read-only, and only a person at a terminal can choose the attachment folder.

const ADDRESS = "owner@example.com";
const DETAIL = {
  id: "INBOX::1::1::abc", folder: "INBOX", uid: 1, subject: "Hello", from: [{ name: "Ann", address: "ann@example.com" }], to: [{ name: "", address: ADDRESS }],
  cc: [], bcc: [], replyTo: [], date: "2026-09-19T10:00:00.000Z", messageId: "<orig@example.com>", references: [], body: "x", text: "x", attachments: [],
  isRead: true, isStarred: false, flags: [], labels: [],
};

async function withServer(options, fn) {
  const { maxAttachmentBytes, attach = true, driveFolder, approval } = options;
  const root = await mkdtemp(join(tmpdir(), "attach-r2-"));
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
      autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false, allowEmptyFolder: true,
      restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0,
      ...(attach ? { allowAttachDir: attachDir } : {}), ...(maxAttachmentBytes ? { maxAttachmentBytes } : {}), ...(driveFolder ? { driveFolder } : {}),
      ...(approval ? { approval } : {}),
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const bundle = accountManager.primary();
  const sent = [];
  bundle.smtpService.sendEmail = async (payload) => { sent.push(payload); return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250" }; };
  bundle.imapService.getEmailById = async () => ({ ...DETAIL });
  const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: options.answer ?? "accept" }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const file = async (name, content) => { const path = join(attachDir, name); await writeFile(path, content); return path; };
  try {
    await fn({ call, sent, bundle, file });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const text = (result) => result.content[0].text;
const json = (result) => JSON.parse(text(result));
const mail = (extra = {}) => ({ to: "bob@example.com", subject: "Hi", body: "text", ...extra });

// ---------------------------------------------------------------- approval question (direct)

const declared = (name) => new Set(Object.keys(TOOLS.find((tool) => tool.name === name).inputSchema.properties));
function approvalRun(name, args, lookups) {
  const asked = [];
  const server = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async (request) => { asked.push(request.message); return { action: "accept" }; },
  };
  const all = { account: () => "owner@example.com", subject: async () => undefined, ...lookups };
  const run = () => applyApprovalPolicy({ mode: "require", server, name, args, declared: declared(name), lookups: all });
  return { asked, run };
}
const sendArgs = (extra = {}) => ({ to: "bob@example.com", subject: "s", body: "b", ...extra });

test("approval: files that could not be checked in time refuse the call and nobody is asked", async () => {
  for (const attachmentFiles of [async () => undefined, async () => { throw new Error("boom"); }]) {
    const { asked, run } = approvalRun("send_email", sendArgs({ attachmentPaths: ["/x/a.txt"] }), { attachmentFiles });
    await assert.rejects(run, /could not be checked in time/);
    assert.deepEqual(asked, []);
  }
});

test("approval: a path or name too long to show whole is refused, never cut; the real file name always shows", async () => {
  const deep = `/${"d".repeat(120)}/`.repeat(5);
  const longPath = `${deep}passwords.kdbx`;
  assert.ok(longPath.length > 500);
  const lookups = { attachmentFiles: async () => ({ files: [{ path: longPath, filename: "holiday.jpg", size: 10 }] }) };
  const refusedRun = approvalRun("send_email", sendArgs({ attachmentPaths: [longPath] }), lookups);
  await assert.rejects(refusedRun.run, /longer than 500 characters/);
  assert.deepEqual(refusedRun.asked, []);

  const longName = approvalRun("send_email", sendArgs({ attachmentPaths: ["/a/b.txt"] }), { attachmentFiles: async () => ({ files: [{ path: "/a/b.txt", filename: "n".repeat(301), size: 1 }] }) });
  await assert.rejects(longName.run, /longer than 300 characters/);

  const shortPath = `/${"d".repeat(100)}/passwords.kdbx`;
  const fine = approvalRun("send_email", sendArgs({ attachmentPaths: [shortPath] }), { attachmentFiles: async () => ({ files: [{ path: shortPath, filename: "holiday.jpg", size: 10 }] }) });
  await fine.run();
  assert.equal(fine.asked.length, 1);
  assert.ok(fine.asked[0].includes("passwords.kdbx\" sent as \"holiday.jpg\""), "the real name and the name it is sent as are both on screen");
});

const bigDraft = (count, withPaths = true) => ({
  id: "d1", to: ["bob@example.com"], cc: [], bcc: [], subject: "Subject", body: "b", isHtml: false,
  attachments: Array.from({ length: count }, (_, index) => ({
    filename: `file-${index}-${"n".repeat(250)}.txt`, content: Buffer.from("abc").toString("base64"),
    ...(withPaths ? { sourcePath: `/${"p".repeat(400)}/file-${index}.txt` } : {}),
  })),
});

test("approval: a draft whose attachment list is too long cannot be sent or scheduled, with the reason; delete_draft is still asked", async () => {
  const draft = async () => bigDraft(8);
  for (const [name, extra] of [["send_draft", {}], ["schedule_draft", { sendAt: "2030-01-01T10:00:00Z" }]]) {
    const { asked, run } = approvalRun(name, { draftId: "d1", ...extra }, { draft });
    await assert.rejects(run, /attachments \(names and the files they were read from\) are too long to show the person in full[\s\S]*update_draft/);
    assert.deepEqual(asked, []);
  }
  const del = approvalRun("delete_draft", { draftId: "d1" }, { draft });
  await del.run();
  assert.equal(del.asked.length, 1);
  assert.doesNotMatch(del.asked[0], /Attachment/);
});

test("approval: schedule_draft shows the send time before the attachments, within the first lines", async () => {
  const { asked, run } = approvalRun("schedule_draft", { draftId: "d1", sendAt: "2030-01-01T10:00:00Z" }, { draft: async () => bigDraft(3) });
  await run();
  const message = asked[0];
  assert.ok(message.indexOf("Send at") > -1 && message.indexOf("Send at") < message.indexOf("Attachments:"));
  assert.ok(message.indexOf("Send at") < 300);
});

// ---------------------------------------------------------------- budget and get_draft

test("update_draft attaching the same file again does not count both copies against the limit", async () => {
  await withServer({ maxAttachmentBytes: 1000 }, async ({ call, file }) => {
    await file("a.bin", Buffer.alloc(600, 1));
    const created = json(await call("create_draft", mail({ attachmentPaths: ["a.bin"] })));
    const again = await call("update_draft", { draftId: created.id, attachmentPaths: ["a.bin"] });
    assert.ok(!again.isError, text(again));
    // A different file that really pushes the total over the limit is still refused.
    await file("b.bin", Buffer.alloc(600, 2));
    const over = await call("update_draft", { draftId: created.id, attachmentPaths: ["b.bin"] });
    assert.equal(over.isError, true);
    assert.match(text(over), /limit for one message/);
  });
});

test("get_draft with includeAttachmentContent never returns the bytes of a file read from disk, but does for base64", async () => {
  await withServer({}, async ({ call, file }) => {
    await file("a.txt", "from disk");
    const inline = Buffer.from("inline bytes").toString("base64");
    const created = json(await call("create_draft", mail({ attachmentPaths: ["a.txt"], attachments: [{ filename: "inline.txt", content: inline }] })));
    for (const includeAttachmentContent of [true, false]) {
      const draft = json(await call("get_draft", { draftId: created.id, includeAttachmentContent }));
      const disk = draft.attachments.find((entry) => entry.filename === "a.txt");
      assert.equal(disk.content, "");
      assert.equal(disk.size, 9);
      assert.ok(disk.sourcePath.endsWith("a.txt"), "the sourcePath stays");
      const base64 = draft.attachments.find((entry) => entry.filename === "inline.txt");
      assert.equal(base64.content, includeAttachmentContent ? inline : "");
    }
  });
});

// ---------------------------------------------------------------- the text the model gets

test("oversize error tells the model to ask the user first, to use the Drive MCP tools or offer to install it, and to use another channel for the password", () => {
  let error;
  try {
    assertAttachmentBudget([{ name: "big.zip", bytes: 3000 }], 1000);
  } catch (caught) { error = caught; }
  const message = error.message;
  assert.match(message, /ASK THE USER FIRST/);
  assert.match(message, /do not upload anything to Drive or create a share link until they have said yes/);
  assert.match(message, /drive_upload/);
  assert.match(message, /drive_share_set_url/);
  assert.match(message, /github\.com\/googlarz\/proton-drive-mcp/);
  assert.match(message, /different channel/);
  assert.match(message, /suggested Drive folder "Mail"/);
  assert.match(driveRecipe("Shared files"), /suggested Drive folder "Shared files"/);
  assert.match(message, /1000 bytes/, "a small limit is shown in bytes, not as 0.0 MB");
  assert.doesNotMatch(message, /0\.0 MB/);
});

test("the tool descriptions say to ask the user before using Drive", () => {
  const send = TOOLS.find((tool) => tool.name === "send_email");
  for (const description of [send.description, send.inputSchema.properties.attachmentPaths.description]) {
    assert.match(description, /ASK THE USER|after asking the user|ask the user/i);
    assert.match(description, /proton-drive-mcp|Proton Drive MCP/);
  }
  assert.match(send.inputSchema.properties.attachmentPaths.description, /github\.com\/googlarz\/proton-drive-mcp/);
});

test("the oversize error through a real call carries the configured Drive folder hint", async () => {
  await withServer({ maxAttachmentBytes: 100, driveFolder: "Outgoing" }, async ({ call, file, sent }) => {
    await file("big.bin", Buffer.alloc(500));
    const result = await call("send_email", mail({ attachmentPaths: ["big.bin"] }));
    assert.equal(result.isError, true);
    assert.match(text(result), /suggested Drive folder "Outgoing"/);
    assert.deepEqual(sent, []);
  });
});

test("without PROTONMAIL_ALLOW_ATTACH_DIR the error tells the model to ask the user which folder and that only the user can set it", async () => {
  await withServer({ attach: false, driveFolder: "Mail" }, async ({ call, sent }) => {
    const result = await call("send_email", mail({ attachmentPaths: ["a.txt"] }));
    assert.equal(result.isError, true);
    const message = text(result);
    assert.match(message, /ASK THE USER which local folder/);
    assert.match(message, /"Mail" or "Shared" inside their Proton Drive sync folder/);
    assert.match(message, /do not suggest "Public"/);
    assert.doesNotMatch(message.replace(/do not suggest "Public"/, ""), /Public/);
    assert.match(message, /Only the user can set it, by running `proton-mail-bridge-client setup-attachments`/);
    assert.match(message, /restarting Claude Desktop/);
    assert.deepEqual(sent, []);
  });
});

test("saving without a download folder gets the same ask-the-user text", async () => {
  // The user is asked for a folder here: a temporary HOME keeps the proposal away from the real home and Drive folder.
  const home = await mkdtemp(join(tmpdir(), "no-download-dir-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    await withServer({ attach: false, answer: "decline" }, async ({ call }) => {
      const result = await call("get_attachment_content", { emailId: DETAIL.id, attachmentId: "1", saveTo: "x.bin" });
      assert.equal(result.isError, true);
      assert.match(text(result), /PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR is not set/);
      assert.match(text(result), /ASK THE USER/);
      assert.match(text(result), /setup-attachments/);
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
});

test("there is no MCP tool that sets or widens a folder the server may read or write", () => {
  for (const tool of TOOLS) {
    assert.doesNotMatch(tool.name, /attach.*(dir|folder)|(dir|folder).*attach|set_.*(dir|folder|path)|configure|setup/i, tool.name);
    for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
      assert.doesNotMatch(property, /^(allowAttachDir|allowFileDownloadDir|attachDir|downloadDir|PROTONMAIL_.*)$/, `${tool.name}.${property}`);
    }
  }
});

test("PROTONMAIL_DRIVE_FOLDER: default Mail, unfilled placeholder is unset, odd values stop the start", () => {
  const was = process.env.TEST_DRIVE_FOLDER;
  try {
    for (const unset of [undefined, "", "  ", "${user_config.drive_folder}"]) {
      if (unset === undefined) delete process.env.TEST_DRIVE_FOLDER; else process.env.TEST_DRIVE_FOLDER = unset;
      assert.equal(parseDriveFolderEnv("TEST_DRIVE_FOLDER"), "Mail");
    }
    process.env.TEST_DRIVE_FOLDER = " Shared/Out ";
    assert.equal(parseDriveFolderEnv("TEST_DRIVE_FOLDER"), "Shared/Out");
    for (const bad of ["../x", "a/../b", "x\ny", "a".repeat(101), "<script>"]) {
      process.env.TEST_DRIVE_FOLDER = bad;
      assert.throws(() => parseDriveFolderEnv("TEST_DRIVE_FOLDER"), /must be a folder name/);
    }
  } finally {
    if (was === undefined) delete process.env.TEST_DRIVE_FOLDER; else process.env.TEST_DRIVE_FOLDER = was;
  }
});

// ---------------------------------------------------------------- Drive MCP heuristic

test("Drive MCP check: found in the Claude Desktop config, the Extensions folder and ~/.claude.json; env values never appear", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "drive-detect-")));
  try {
    const desktop = join(home, "Library", "Application Support", "Claude");
    await mkdir(join(desktop, "Claude Extensions", "ant.dir.proton-drive"), { recursive: true });
    await writeFile(join(desktop, "claude_desktop_config.json"), JSON.stringify({
      mcpServers: {
        "proton-mail-bridge": { command: "node", args: ["x"], env: { PROTONMAIL_PASSWORD: "hunter2" } },
        files: { command: "npx", args: ["-y", "proton-drive-mcp"], env: { DRIVE_SECRET: "s3cret-token" } },
      },
    }));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { "Proton_Drive": { command: "x" } }, projects: { "/p": { mcpServers: { "my-proton-drive": { command: "y" } } } } }));
    const result = await detectDriveMcp({ home, platform: "darwin" });
    assert.equal(result.found, true);
    assert.equal(result.status, "found");
    assert.deepEqual(result.matches.map((match) => match.source).sort(), ["Claude Desktop config", "Claude Extensions", "~/.claude.json", "~/.claude.json (a project)"]);
    const printed = JSON.stringify(result) + driveMcpLine(result);
    for (const secret of ["hunter2", "s3cret-token", "npx", "-y"]) assert.ok(!printed.includes(secret), `${secret} is not printed`);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Drive MCP check: nothing found says 'not found (heuristic)' with the install link, never 'absent'; broken files are tolerated", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "drive-detect-")));
  try {
    const config = join(home, ".config", "Claude");
    await mkdir(config, { recursive: true });
    await writeFile(join(config, "claude_desktop_config.json"), "{ not json");
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { github: { command: "gh" } } }));
    const result = await detectDriveMcp({ home, platform: "linux", xdgConfigHome: join(home, ".config") });
    assert.equal(result.found, false);
    assert.equal(result.status, "not found (heuristic)");
    assert.match(result.note, /github\.com\/googlarz\/proton-drive-mcp/);
    assert.doesNotMatch(JSON.stringify(result) + driveMcpLine(result), /absent|not installed|missing/i);
    assert.match(driveMcpLine(result), /^Proton Drive MCP: not found \(heuristic\)/);
    const empty = await detectDriveMcp({ home: join(home, "nothing"), platform: "win32", appData: join(home, "nothing", "AppData") });
    assert.equal(empty.found, false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("run_doctor reports the Drive MCP heuristic", async () => {
  await withServer({}, async ({ call }) => {
    const report = json(await call("run_doctor", { includeSmtp: false, includeImap: false }));
    assert.ok(["found", "not found (heuristic)"].includes(report.protonDriveMcp.status));
    assert.ok(Array.isArray(report.protonDriveMcp.checked));
  });
});

// ---------------------------------------------------------------- the attachment folder (human-run)

async function folderFixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "attach-folder-")));
  const data = join(home, ".proton-mail-bridge-client");
  await mkdir(data, { recursive: true });
  return { home, data, context: { home, dataDirs: [data] }, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("the folder check creates a missing folder with mode 0700 and expands ~", async () => {
  const { home, context, cleanup } = await folderFixture();
  try {
    const made = await validateAttachmentsFolder("~/Mail out", context);
    assert.equal(made.path, join(home, "Mail out"));
    assert.equal(made.created, true);
    // Windows has no Unix permission bits.
    if (process.platform !== "win32") assert.equal((await stat(made.path)).mode & 0o777, 0o700);
    const again = await validateAttachmentsFolder(made.path, context);
    assert.equal(again.created, false);
  } finally { await cleanup(); }
});

test("the folder check refuses a relative path, a filesystem root, the home directory and above, the data directory and inside it, and a file", async () => {
  const { home, data, context, cleanup } = await folderFixture();
  try {
    await writeFile(join(home, "plain.txt"), "x");
    const cases = [
      ["relative/path", /absolute path/],
      ["", /No folder/],
      ["/", /filesystem root/],
      [home, /home directory/],
      [join(home, ".."), /home directory/],
      ["~", /home directory/],
      [data, /data directory/],
      [join(data, "attachments"), /data directory/],
      [join(home, "plain.txt"), /not a folder/],
    ];
    for (const [input, pattern] of cases) await assert.rejects(validateAttachmentsFolder(input, context), pattern, input);
    await assert.rejects(validateAttachmentsFolder(join(home, "a\0b"), context), /NUL/);
    // Nothing was created by a refused call.
    await assert.rejects(stat(join(data, "attachments")), /ENOENT/);
  } finally { await cleanup(); }
});

test("suggestions: Mail and Shared inside a Proton Drive sync folder when there is one, a plain folder always, never Public", async () => {
  const { home, cleanup } = await folderFixture();
  try {
    assert.deepEqual(suggestFolders({ home, platform: "linux" }), [join(home, "Mail attachments")]);
    await mkdir(join(home, "Proton Drive"));
    await mkdir(join(home, "Library", "CloudStorage", "ProtonDrive-me@example.com"), { recursive: true });
    const options = suggestFolders({ home, platform: "darwin", driveFolder: "Mail" });
    assert.ok(options.includes(join(home, "Proton Drive", "Mail")));
    assert.ok(options.includes(join(home, "Proton Drive", "Shared")));
    assert.ok(options.includes(join(home, "Library", "CloudStorage", "ProtonDrive-me@example.com", "Mail")));
    assert.ok(options.includes(join(home, "Mail attachments")));
    assert.ok(options.every((option) => !/public/i.test(option)));
  } finally { await cleanup(); }
});

const fakeTerminal = (answers) => {
  const out = [];
  const asked = [];
  return { out, asked, ask: async (prompt) => { asked.push(prompt); return answers.shift() ?? ""; }, write: (chunk) => void out.push(chunk) };
};

test("choosing a folder: shows suggestions and the everything-can-be-attached warning, takes a number, asks again after a refused answer", async () => {
  const { home, context, cleanup } = await folderFixture();
  try {
    const terminal = fakeTerminal([home, "relative", "1"]);
    const chosen = await chooseAttachmentsFolder(terminal, context);
    assert.equal(chosen.path, join(home, "Mail attachments"));
    const shown = terminal.out.join("");
    assert.match(shown, /1\. .*Mail attachments/);
    assert.match(shown, /dotfiles and subfolders included/);
    assert.match(shown, /Not "Public"/);
    assert.match(shown, /home directory/);
    assert.match(shown, /absolute path/);
    assert.equal(terminal.asked.length, 3);
    assert.equal(await chooseAttachmentsFolder(fakeTerminal([""]), context), undefined, "empty skips");
    const viaDir = await chooseAttachmentsFolder(fakeTerminal([]), context, join(home, "from-dir"));
    assert.equal(viaDir.path, join(home, "from-dir"));
  } finally { await cleanup(); }
});

async function desktopConfig(home, env = {}) {
  const configPath = join(home, "claude_desktop_config.json");
  await writeFile(configPath, JSON.stringify({
    theme: "dark",
    mcpServers: {
      other: { command: "other" },
      "proton-mail-bridge": { command: "node", args: ["dist/index.js"], cwd: "/x", env: { PROTONMAIL_PASSWORD: "pw", PROTONMAIL_DATA_DIR: join(home, ".proton-mail-bridge-client"), ...env } },
    },
  }));
  return configPath;
}

test("setup-attachments writes PROTONMAIL_ALLOW_ATTACH_DIR into the Claude Desktop config, keeps everything else, and says to restart", async () => {
  const { home, cleanup } = await folderFixture();
  try {
    const configPath = await desktopConfig(home);
    const terminal = fakeTerminal([join(home, "Shared"), "n"]);
    const result = await setupAttachmentsFolder(terminal, { configPath, home, platform: "linux" });
    assert.equal(result.changed, true);
    assert.equal(result.folder, join(home, "Shared"));
    assert.equal(result.downloadDirSet, false);
    const written = JSON.parse(await readFile(configPath, "utf8"));
    const env = written.mcpServers["proton-mail-bridge"].env;
    assert.equal(env.PROTONMAIL_ALLOW_ATTACH_DIR, join(home, "Shared"));
    assert.equal(env.PROTONMAIL_PASSWORD, "pw");
    assert.equal(env.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR, undefined, "download dir only on a yes");
    assert.deepEqual(written.mcpServers.other, { command: "other" });
    assert.equal(written.theme, "dark");
    if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    assert.match(terminal.out.join(""), /Restart Claude Desktop/);
    assert.ok(!terminal.out.join("").includes("pw\""), "no config value is printed");
  } finally { await cleanup(); }
});

test("setup-attachments sets the download folder only when it is unset and the person agrees", async () => {
  const { home, cleanup } = await folderFixture();
  try {
    const configPath = await desktopConfig(home);
    const yes = await setupAttachmentsFolder(fakeTerminal([join(home, "Shared"), "y"]), { configPath, home, platform: "linux" });
    assert.equal(yes.downloadDirSet, true);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).mcpServers["proton-mail-bridge"].env.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR, join(home, "Shared"));
    // Already set: not asked, not changed.
    const keep = await desktopConfig(home, { PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR: "/somewhere/else" });
    const terminal = fakeTerminal([join(home, "Other")]);
    const result = await setupAttachmentsFolder(terminal, { configPath: keep, home, platform: "linux" });
    assert.equal(terminal.asked.length, 1, "no question about the download folder");
    assert.equal(result.downloadDirSet, false);
    assert.equal(JSON.parse(await readFile(keep, "utf8")).mcpServers["proton-mail-bridge"].env.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR, "/somewhere/else");
  } finally { await cleanup(); }
});

test("setup-attachments: a skipped answer changes nothing; no install entry is an error; the data dir from the config is refused", async () => {
  const { home, data, cleanup } = await folderFixture();
  try {
    const configPath = await desktopConfig(home);
    const before = await readFile(configPath, "utf8");
    assert.equal((await setupAttachmentsFolder(fakeTerminal([""]), { configPath, home, platform: "linux" })).changed, false);
    assert.equal(await readFile(configPath, "utf8"), before);
    const custom = join(home, "my-data");
    await mkdir(custom);
    const customConfig = await desktopConfig(home, { PROTONMAIL_DATA_DIR: custom });
    const terminal = fakeTerminal([custom, ""]);
    await setupAttachmentsFolder(terminal, { configPath: customConfig, home, platform: "linux" });
    assert.match(terminal.out.join(""), /data directory/);
    void data;
    const empty = join(home, "empty.json");
    await writeFile(empty, "{}");
    await assert.rejects(setupAttachmentsFolder(fakeTerminal([join(home, "Shared"), "n"]), { configPath: empty, home, platform: "linux" }), /no "proton-mail-bridge" entry|There is no "proton-mail-bridge" entry/);
  } finally { await cleanup(); }
});

test("the setup-attachments command needs a person at a terminal, is listed, and nothing is changed without one", async () => {
  assert.ok(COMMAND_SPECS["setup-attachments"]);
  assert.deepEqual(COMMAND_SPECS["setup-attachments"].flags, ["dir"]);
  const { home, cleanup } = await folderFixture();
  try {
    const configPath = await desktopConfig(home);
    const before = await readFile(configPath, "utf8");
    const terminal = { ...fakeTerminal([join(home, "Shared")]), isInteractive: () => false };
    await assert.rejects(runSetupAttachments({ command: "setup-attachments", positionals: [], flags: {}, lists: {} }, terminal, { configPath, home }), /needs an interactive terminal/);
    assert.equal(await readFile(configPath, "utf8"), before);
    const live = { ...fakeTerminal([]), isInteractive: () => true };
    const result = await runSetupAttachments({ command: "setup-attachments", positionals: [], flags: { dir: join(home, "FromFlag") }, lists: {} }, { ...live, ask: async () => "n" }, { configPath, home, platform: "linux" });
    assert.equal(result.folder, join(home, "FromFlag"));
  } finally { await cleanup(); }
});

test("concurrent update_draft additions preserve both files and enforce the combined limit", async () => {
  await withServer({ maxAttachmentBytes: 6 }, async ({ call, file, bundle }) => {
    await file("a", "abc");
    await file("b", "def");
    await file("c", "ghij");
    for (const other of ["b", "c"]) {
      const { id } = json(await call("create_draft", mail({ syncToRemote: false })));
      const results = await Promise.all(["a", other].map((path) =>
        call("update_draft", { draftId: id, attachmentPaths: [path], syncToRemote: false })));
      const names = (await bundle.draftStore.getDraft(id)).attachments.map((item) => item.filename);
      if (other === "b") {
        assert.deepEqual(results.filter((result) => result.isError), []);
        assert.deepEqual(names.sort(), ["a", "b"]);
      } else {
        const failed = results.filter((result) => result.isError);
        assert.equal(failed.length, 1);
        assert.match(text(failed[0]), /limit for one message/);
        assert.equal(names.length, 1);
      }
    }
  });
});
