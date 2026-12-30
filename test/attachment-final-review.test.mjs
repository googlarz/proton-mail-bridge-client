import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { TOOLS } from "../dist/tools/definitions.js";
import { applyApprovalPolicy } from "../dist/utils/approval.js";
import { buildConfigFromEnv } from "../dist/config-env.js";
import { attachFolderProblem } from "../dist/utils/attach-folder-policy.js";
import { driveFolderOrDefault } from "../dist/utils/attachment-files.js";
import { detectDriveMcp } from "../dist/utils/drive-mcp-detect.js";
import { setupAttachmentsFolder, suggestFolders, validateAttachmentsFolder } from "../dist/scripts/attachments-folder.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

// Final review round: server refusals reach the person's approval path whole, update_draft validates attachmentPaths, the folder
// rules are shared by the wizard and the server start, replacing a configured folder needs a yes, and the Drive MCP check is narrow.

const ADDRESS = "owner@example.com";
const DETAIL = {
  id: "INBOX::1::1::abc", folder: "INBOX", uid: 1, subject: "Hello", from: [{ name: "Ann", address: "ann@example.com" }], to: [{ name: "", address: ADDRESS }],
  cc: [], bcc: [], replyTo: [], date: "2026-09-19T10:00:00.000Z", messageId: "<orig@example.com>", references: [], body: "x", text: "x", attachments: [],
  isRead: true, isStarred: false, flags: [], labels: [],
};

async function withServer(options, fn) {
  const { maxAttachmentBytes, attach = true, approval } = options;
  const root = await mkdtemp(join(tmpdir(), "attach-final-"));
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
      ...(attach ? { allowAttachDir: attachDir } : {}), ...(maxAttachmentBytes ? { maxAttachmentBytes } : {}), ...(approval ? { approval } : {}),
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const bundle = accountManager.primary();
  const sent = [];
  bundle.smtpService.sendEmail = async (payload) => { sent.push(payload); return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250" }; };
  bundle.imapService.getEmailById = async () => ({ ...DETAIL });
  const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
  const asked = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return { action: "accept" }; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const file = async (name, content) => { const path = join(attachDir, name); await writeFile(path, content); return path; };
  try {
    await fn({ call, sent, asked, bundle, file });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const text = (result) => result.content[0].text;
const json = (result) => JSON.parse(text(result));
const mail = (extra = {}) => ({ to: "bob@example.com", subject: "Hi", body: "text", ...extra });
const declared = (name) => new Set(Object.keys(TOOLS.find((tool) => tool.name === name).inputSchema.properties));

// ---------------------------------------------------------------- 1. refusals under approval arrive whole

test("with approval on, the unset-folder refusal arrives whole, setup-attachments command included, for a ~100-character file name", async () => {
  await withServer({ attach: false, approval: "require" }, async ({ call, asked, sent }) => {
    const result = await call("send_email", mail({ attachmentPaths: [`${"n".repeat(96)}.pdf`] }));
    assert.equal(result.isError, true);
    const message = text(result);
    assert.match(message, /would be refused, so the user was not asked/);
    for (const part of [/ASK THE USER which local folder/, /"Mail" or "Shared" inside their Proton Drive sync folder/, /do not suggest "Public"/, /`proton-mail-bridge-client setup-attachments`/, /restarting Claude Desktop/, /base64 in `attachments`/]) assert.match(message, part);
    assert.deepEqual(asked, []);
    assert.deepEqual(sent, []);
  });
});

test("with approval on, the over-limit refusal arrives whole: ask first, the Drive steps, the install link, the other channel", async () => {
  await withServer({ approval: "require", maxAttachmentBytes: 100 }, async ({ call, asked, sent, file }) => {
    const name = `${"b".repeat(96)}.zip`;
    await file(name, Buffer.alloc(500));
    const result = await call("send_email", mail({ attachmentPaths: [name] }));
    assert.equal(result.isError, true);
    const message = text(result);
    for (const part of [/ASK THE USER FIRST/, /drive_upload/, /drive_share_set_url/, /github\.com\/googlarz\/proton-drive-mcp/, /different channel/, /suggested Drive folder "Mail"/, new RegExp(name)]) assert.match(message, part);
    assert.ok(message.length > 900, "longer than the old 400-character cut");
    assert.deepEqual(asked, []);
    assert.deepEqual(sent, []);
  });
});

test("a long refusal from the file lookup (300-character name, 500-character path) is relayed uncut, but still bounded", async () => {
  const server = { getClientCapabilities: () => ({ elicitation: { form: {} } }), elicitInput: async () => ({ action: "accept" }) };
  const lookups = (error) => ({ account: () => "a", subject: async () => undefined, attachmentFiles: async () => ({ files: [], error }) });
  const long = `The file "${"n".repeat(300)}" at ${"p".repeat(500)} is bad. ${"Steps. ".repeat(250)}THE-END`;
  const call = (error) => applyApprovalPolicy({ mode: "require", server, name: "send_email", args: { to: "b@example.com", subject: "s", body: "b", attachmentPaths: ["x"] }, declared: declared("send_email"), lookups: lookups(error) });
  await assert.rejects(call(long), (error) => error.message.includes("THE-END") && error.message.length > 2500);
  await assert.rejects(call("x".repeat(100000)), (error) => error.message.length < 4400);
  // Other refusals keep their short cut.
  const other = await applyApprovalPolicy({ mode: "require", server, name: "send_email", args: { to: "b@example.com", subject: "s", body: "b", attachmentPaths: ["x"] }, declared: declared("send_email"), lookups: { account: () => "a", subject: async () => undefined, attachmentFiles: async () => undefined } }).catch((error) => error.message);
  assert.match(other, /could not be checked/);
});

// ---------------------------------------------------------------- 2. update_draft validates attachmentPaths

test("update_draft: attachmentPaths of the wrong type is an error, not silently ignored", async () => {
  await withServer({}, async ({ call, file }) => {
    await file("a.txt", "x");
    const created = json(await call("create_draft", mail()));
    for (const bad of ["a.txt", { path: "a.txt" }, 5, true]) {
      const result = await call("update_draft", { draftId: created.id, subject: "new", attachmentPaths: bad });
      assert.equal(result.isError, true, JSON.stringify(bad));
      assert.match(text(result), /attachmentPaths must be an array/);
    }
    const fine = await call("update_draft", { draftId: created.id, attachmentPaths: ["a.txt"] });
    assert.ok(!fine.isError, text(fine));
    const empty = await call("update_draft", { draftId: created.id, attachmentPaths: [] });
    assert.ok(!empty.isError, text(empty));
  });
});

// ---------------------------------------------------------------- 3 and 4. the folder rules

const bare = async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "folder-rules-")));
  const data = join(home, ".proton-mail-bridge-client");
  await mkdir(data, { recursive: true });
  return { home, data, cleanup: () => rm(home, { recursive: true, force: true }) };
};

test("the folder rules refuse keys, credentials, Claude Desktop settings, the install folder and anything inside them", async () => {
  const { home, data, cleanup } = await bare();
  try {
    const install = join(home, "app");
    const claude = join(home, "Library", "Application Support", "Claude");
    const context = { home, platform: "darwin", dataDirs: [data], installDir: install };
    for (const folder of [join(home, ".ssh"), join(home, ".ssh", "keys"), join(home, ".gnupg"), join(home, ".aws"), join(home, ".config"), join(home, ".config", "x", "y"), claude, join(claude, "Claude Extensions"), install, join(install, "dist")]) {
      assert.match(attachFolderProblem(folder, context) ?? "", /holds keys, credentials or this program's own files/, folder);
    }
    for (const folder of [join(home, "Library", "Application Support"), join(home, "Library")]) {
      assert.match(attachFolderProblem(folder, context) ?? "", /contains the Claude Desktop configuration/, folder);
    }
    assert.match(attachFolderProblem(home, context) ?? "", /home directory/);
    assert.match(attachFolderProblem(data, context) ?? "", /data directory/);
    assert.equal(attachFolderProblem(join(home, "Documents", "Outgoing"), context), undefined);
    assert.equal(attachFolderProblem(join(home, "Proton Drive", "Mail"), context), undefined);
    // A config file that CLAUDE_DESKTOP_CONFIG_PATH names keeps its folder out too, however it is located.
    const custom = join(home, "cfg", "claude.json");
    assert.match(attachFolderProblem(join(home, "cfg"), { ...context, claudeConfigFiles: [custom] }) ?? "", /contains the Claude Desktop configuration/);
    assert.equal(attachFolderProblem(join(home, "cfg", "other"), { ...context, claudeConfigFiles: [custom] }), undefined);
  } finally { await cleanup(); }
});

test("the wizard folder check applies the same rules and creates nothing when it refuses", async () => {
  const { home, cleanup } = await bare();
  try {
    const context = { home, platform: "linux", dataDirs: [join(home, ".proton-mail-bridge-client")], installDir: join(home, "app") };
    for (const folder of [join(home, ".ssh", "mail"), join(home, ".aws"), join(home, ".config", "mail"), join(home, ".config", "Claude")]) {
      await assert.rejects(validateAttachmentsFolder(folder, context), /holds keys, credentials/, folder);
    }
    await assert.rejects(readFile(join(home, ".ssh", "mail")), /ENOENT/);
    await assert.rejects(readFile(join(home, ".aws")), /ENOENT/);
  } finally { await cleanup(); }
});

test("choosing a folder that contains the Claude config is refused, so it can never become the download folder either", async () => {
  const { home, cleanup } = await bare();
  try {
    const cfgDir = join(home, "stuff");
    await mkdir(cfgDir);
    const configPath = join(cfgDir, "claude_desktop_config.json");
    await writeFile(configPath, JSON.stringify({ mcpServers: { "proton-mail-bridge": { command: "node", env: { PROTONMAIL_PASSWORD: "pw" } } } }));
    const before = await readFile(configPath, "utf8");
    const out = [];
    const terminal = { ask: async () => (out.length > 40 ? "" : [cfgDir, ""][out.push("q") - 1] ?? ""), write: () => {} };
    const result = await setupAttachmentsFolder(terminal, { configPath, home, platform: "linux" });
    assert.equal(result.changed, false);
    assert.equal(await readFile(configPath, "utf8"), before);
  } finally { await cleanup(); }
});

test("a dangling symbolic link into the data directory gets the data-directory message, not a raw ENOENT; other broken links are named", async () => {
  const { home, data, cleanup } = await bare();
  try {
    const context = { home, platform: "linux", dataDirs: [data], installDir: join(home, "app") };
    await symlink(join(data, "not-there-yet"), join(home, "sneaky"));
    await assert.rejects(validateAttachmentsFolder(join(home, "sneaky"), context), /data directory/);
    await symlink(join(home, "nowhere"), join(home, "broken"));
    await assert.rejects(validateAttachmentsFolder(join(home, "broken"), context), /symbolic link that points nowhere/);
    await symlink(join(home, ".ssh"), join(home, "keys-link"));
    await assert.rejects(validateAttachmentsFolder(join(home, "keys-link"), context), /holds keys, credentials/);
    // A link to a good folder is fine.
    await mkdir(join(home, "good"));
    await symlink(join(home, "good"), join(home, "good-link"));
    assert.equal((await validateAttachmentsFolder(join(home, "good-link"), context)).created, false);
  } finally { await cleanup(); }
});

// The server at start holds PROTONMAIL_ALLOW_ATTACH_DIR to the same rules.
async function withEnv(values, fn) {
  const was = {};
  for (const [key, value] of Object.entries(values)) { was[key] = process.env[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await fn(); } finally { for (const [key, value] of Object.entries(was)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

test("server start refuses PROTONMAIL_ALLOW_ATTACH_DIR set to the home directory or above, a root, the data directory or inside it, and secret folders", async () => {
  const { home, data, cleanup } = await bare();
  try {
    const base = { PROTONMAIL_USERNAME: "a@example.com", PROTONMAIL_PASSWORD: "x", PROTONMAIL_DATA_DIR: data, PROTONMAIL_MAX_ATTACHMENT_BYTES: undefined };
    const start = (dir) => withEnv({ ...base, PROTONMAIL_ALLOW_ATTACH_DIR: dir }, () => buildConfigFromEnv());
    for (const dir of [homedir(), dirname(homedir()), "/", data, join(data, "attachments"), join(homedir(), ".ssh"), join(homedir(), ".config", "x")]) {
      await assert.rejects(start(dir), /PROTONMAIL_ALLOW_ATTACH_DIR .*setup-attachments/s, dir);
    }
    const good = join(home, "Outgoing");
    await mkdir(good);
    assert.equal((await start(good)).runtime.allowAttachDir, good);
    assert.equal((await start(undefined)).runtime.allowAttachDir, undefined);
  } finally { await cleanup(); }
});

// ---------------------------------------------------------------- 5. replacing a configured folder

async function configured(home, current) {
  const configPath = join(home, "cfg", "claude_desktop_config.json");
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ mcpServers: { "proton-mail-bridge": { command: "node", env: { PROTONMAIL_PASSWORD: "pw", ...(current ? { PROTONMAIL_ALLOW_ATTACH_DIR: current } : {}) } } } }));
  return configPath;
}
const attachDirOf = async (configPath) => JSON.parse(await readFile(configPath, "utf8")).mcpServers["proton-mail-bridge"].env.PROTONMAIL_ALLOW_ATTACH_DIR;
const terminalWith = (answers) => { const out = []; const asked = []; return { out, asked, ask: async (prompt) => { asked.push(prompt); return answers.shift() ?? ""; }, write: (chunk) => void out.push(chunk) }; };

test("setup-attachments --dir with a folder already set asks y/N before replacing; no or an empty answer keeps it, yes replaces it", async () => {
  const { home, cleanup } = await bare();
  try {
    const old = join(home, "Old");
    const configPath = await configured(home, old);
    const next = join(home, "Next");
    for (const answer of ["", "n", "no", "maybe"]) {
      const terminal = terminalWith([answer]);
      const result = await setupAttachmentsFolder(terminal, { configPath, home, platform: "linux", dir: next });
      assert.equal(result.changed, false, answer);
      assert.match(terminal.asked[0], /A folder is already set: .*Old\nReplace it with .*Next\? \[y\/N\]/);
      assert.equal(await attachDirOf(configPath), old);
    }
    const yes = terminalWith(["y", "n"]);
    const result = await setupAttachmentsFolder(yes, { configPath, home, platform: "linux", dir: next });
    assert.equal(result.changed, true);
    assert.equal(await attachDirOf(configPath), next);
    // The same folder again is not a replacement: no question.
    const same = terminalWith(["n"]);
    await setupAttachmentsFolder(same, { configPath, home, platform: "linux", dir: next });
    assert.ok(same.asked.every((prompt) => !/already set/.test(prompt)));
  } finally { await cleanup(); }
});

test("the setup-attachments command has no --yes: only a person at a terminal replaces a folder", async () => {
  const { COMMAND_SPECS } = await import("../dist/cli.js");
  assert.deepEqual(COMMAND_SPECS["setup-attachments"].flags, ["dir"]);
});

// ---------------------------------------------------------------- 6. the Drive MCP check

test("Drive MCP check: matches a server by its name or the known package, not by a ProtonDrive path in the arguments", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "drive-narrow-")));
  try {
    const desktop = join(home, "Library", "Application Support", "Claude");
    await mkdir(desktop, { recursive: true });
    const write = (servers) => writeFile(join(desktop, "claude_desktop_config.json"), JSON.stringify({ mcpServers: servers }));
    await write({
      filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Library/CloudStorage/ProtonDrive-me@proton.me/Mail"] },
      notes: { command: "node", args: ["/Users/me/ProtonDrive/tools/server.js"] },
    });
    assert.equal((await detectDriveMcp({ home, platform: "darwin" })).found, false);
    for (const servers of [
      { a: { command: "npx", args: ["-y", "proton-drive-mcp"] } },
      { a: { command: "npx", args: ["proton-drive-mcp@1.2.3"] } },
      { a: { command: "npx", args: ["@googlarz/proton-drive-mcp"] } },
      { a: { command: "/usr/local/bin/proton-drive-mcp", args: [] } },
      { "Proton Drive": { command: "node" } },
    ]) {
      await write(servers);
      assert.equal((await detectDriveMcp({ home, platform: "darwin" })).found, true, JSON.stringify(servers));
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- 7. PROTONMAIL_DRIVE_FOLDER in setup-attachments

test("setup-attachments reads PROTONMAIL_DRIVE_FOLDER like the server: placeholders and hostile values fall back to Mail and never appear", async () => {
  assert.equal(driveFolderOrDefault(undefined), "Mail");
  assert.equal(driveFolderOrDefault("${user_config.drive_folder}"), "Mail");
  assert.equal(driveFolderOrDefault(" Outgoing "), "Outgoing");
  for (const bad of ["../x", "a\nb", "\u001b[31mred", "<b>x</b>", "x".repeat(101)]) assert.equal(driveFolderOrDefault(bad), "Mail", JSON.stringify(bad));
  const { home, cleanup } = await bare();
  try {
    for (const hostile of ["${user_config.drive_folder}", "\u001b]0;pwned\u0007 ../.."]) {
      const configPath = join(home, "cfg", "claude_desktop_config.json");
      await mkdir(dirname(configPath), { recursive: true });
      await writeFile(configPath, JSON.stringify({ mcpServers: { "proton-mail-bridge": { command: "node", env: { PROTONMAIL_DRIVE_FOLDER: hostile } } } }));
      const terminal = terminalWith([""]);
      await setupAttachmentsFolder(terminal, { configPath, home, platform: "linux" });
      const shown = terminal.out.join("");
      assert.ok(!shown.includes("pwned") && !shown.includes("${"), JSON.stringify(hostile));
      assert.match(shown, /named "Mail" or "Shared"/);
    }
    await mkdir(join(home, "Proton Drive"));
    assert.ok(suggestFolders({ home, platform: "linux", driveFolder: driveFolderOrDefault("../x") }).includes(join(home, "Proton Drive", "Mail")));
  } finally { await cleanup(); }
});

test("server start holds PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR to the same rules", async () => {
  const { home, data, cleanup } = await bare();
  try {
    const base = { PROTONMAIL_USERNAME: "a@example.com", PROTONMAIL_PASSWORD: "x", PROTONMAIL_DATA_DIR: data, PROTONMAIL_ALLOW_ATTACH_DIR: undefined };
    const start = (dir) => withEnv({ ...base, PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR: dir }, () => buildConfigFromEnv());
    for (const dir of ["relative/dir", homedir(), dirname(homedir()), "/", join(homedir(), ".ssh"), join(homedir(), ".config", "x")]) {
      await assert.rejects(start(dir), /PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR/, dir);
    }
    for (const dir of [join(home, "Incoming"), join(data, "attachments")]) assert.equal((await start(dir)).runtime.allowFileDownloadDir, dir);
  } finally { await cleanup(); }
});
