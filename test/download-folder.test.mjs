import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { askDownloadFolderAtTerminal } from "../dist/cli.js";
import { describeDownloadFolder, ensureDownloadFolder, proposeDownloadFolder, savesToDisk } from "../dist/tools/download-folder.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

// The folder asked for on the first save when PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR is not set. HOME is a temporary folder in
// every test: the real home and Proton Drive folder are never looked at or written.

const ADDRESS = "owner@example.com";
const posixOnly = { skip: process.platform === "win32" };

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), "download-folder-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, env: process.env.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR;
  const dataDir = join(home, ".proton-mail-bridge-client");
  const config = (runtime = {}) => ({ dataDir, accounts: [{ dataDir }], runtime: { ...runtime } });
  try {
    await fn({ home, dataDir, config, stored: join(dataDir, "download-folder.json"), downloads: join(home, "Downloads", "Proton Mail") });
  } finally {
    for (const [key, value] of [["HOME", saved.HOME], ["USERPROFILE", saved.USERPROFILE], ["PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR", saved.env]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await closeTrackedIndexes();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// A client that answers each question with the next of `answers` (the last one repeats).
function person(...answers) {
  const asked = [];
  return {
    asked,
    getClientCapabilities: () => ({ elicitation: {} }),
    elicitInput: async (params) => { asked.push(params); return answers[Math.min(asked.length, answers.length) - 1]; },
  };
}
const accept = (folder) => ({ action: "accept", content: folder === undefined ? { choice: "use the proposal" } : { choice: "other path", folder } });
const noElicitation = { getClientCapabilities: () => ({}), elicitInput: async () => { throw new Error("must not be asked"); } };

test("which calls write a file", () => {
  for (const name of ["save_attachment", "save_attachments", "export_email"]) assert.equal(savesToDisk(name, {}), true, name);
  assert.equal(savesToDisk("get_attachment_content", { saveTo: "a.pdf" }), true);
  assert.equal(savesToDisk("get_attachment_content", {}), false);
  assert.equal(savesToDisk("list_attachments", {}), false);
});

test("the proposal is in a Proton Drive sync folder when there is one, else in Downloads", async () => {
  await withHome(async ({ home, config, downloads }) => {
    assert.deepEqual(proposeDownloadFolder(config(), "darwin"), { path: downloads, inDrive: false });
    const drive = join(home, "Library", "CloudStorage", "ProtonDrive-owner@example.com-folder");
    await mkdir(drive, { recursive: true });
    assert.deepEqual(proposeDownloadFolder(config(), "darwin"), { path: join(drive, "Mail"), inDrive: true });
    assert.equal(proposeDownloadFolder(config({ driveFolder: "Post" }), "darwin").path, join(drive, "Post"));
    assert.equal(existsSync(join(drive, "Mail")), false, "proposing creates nothing");
  });
});

test("accepting the proposal creates it, remembers it privately and does not ask again", async () => {
  await withHome(async ({ config, stored, downloads }) => {
    const first = config();
    const other = { autoSyncFolder: "INBOX" };
    const server = person(accept());
    await ensureDownloadFolder({ config: first, runtimes: [other], server });
    assert.equal(first.runtime.allowFileDownloadDir, downloads);
    assert.equal(other.allowFileDownloadDir, downloads, "an account's copy of the settings gets it too");
    assert.ok((await stat(downloads)).isDirectory());
    assert.equal(JSON.parse(await readFile(stored, "utf8")).path, downloads);
    if (process.platform !== "win32") assert.equal((await stat(stored)).mode & 0o777, 0o600);
    assert.doesNotMatch(server.asked[0].message, /uploaded to Proton Drive/);
    await ensureDownloadFolder({ config: first, server });
    await ensureDownloadFolder({ config: config(), server });
    assert.equal(server.asked.length, 1);
    assert.deepEqual(await describeDownloadFolder(config()), { source: "remembered", path: downloads });
  });
});

test("a proposal inside Proton Drive says files there are uploaded", async () => {
  await withHome(async ({ home, config }) => {
    await mkdir(join(home, "Proton Drive"));
    const server = person({ action: "cancel" });
    await assert.rejects(ensureDownloadFolder({ config: config(), server }), /uploaded to Proton Drive/);
    assert.match(server.asked[0].message, /files saved there are uploaded to Proton Drive/);
    assert.equal(existsSync(join(home, "Proton Drive", "Mail")), false);
  });
});

test("parallel saves ask once", async () => {
  await withHome(async ({ config }) => {
    const server = person(accept());
    await Promise.all([ensureDownloadFolder({ config: config(), server }), ensureDownloadFolder({ config: config(), server })]);
    assert.equal(server.asked.length, 1);
  });
});

test("a typed folder is held to the download folder rules and the data directory", posixOnly, async () => {
  await withHome(async ({ home, dataDir, config }) => {
    await mkdir(join(home, ".ssh"));
    await mkdir(dataDir, { recursive: true });
    await symlink(dataDir, join(home, "link-to-data"));
    const refusedOnes = ["/", home, "relative/folder", join(home, ".ssh"), dataDir, join(dataDir, "attachments"), join(home, "link-to-data")];
    for (const [index, bad] of refusedOnes.entries()) {
      const server = person(accept(bad), { action: "cancel" });
      // A "no" is remembered per data directory, so each case has its own; the real one stays protected as an account's.
      const fresh = { ...config(), dataDir: join(dataDir, `case-${index}`) };
      await assert.rejects(ensureDownloadFolder({ config: fresh, server }), /nothing was saved/, bad);
      assert.match(server.asked[1].message, /That folder cannot be used/, bad);
      assert.equal(fresh.runtime.allowFileDownloadDir, undefined, bad);
      assert.equal(existsSync(join(fresh.dataDir, "download-folder.json")), false, bad);
    }
    const good = config();
    await ensureDownloadFolder({ config: good, server: person(accept("~/Elsewhere")) });
    assert.equal(good.runtime.allowFileDownloadDir, join(home, "Elsewhere"));
  });
});

test("saying no saves nothing, gives the instructions and is not asked again in this run", async () => {
  for (const action of ["decline", "cancel"]) {
    await withHome(async ({ config, stored, downloads }) => {
      const server = person({ action });
      const error = await ensureDownloadFolder({ config: config(), server }).then(() => undefined, (caught) => caught);
      assert.match(error.message, /PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR/);
      assert.ok(error.message.includes(downloads));
      assert.match(error.message, /Attachment download directory/);
      await assert.rejects(ensureDownloadFolder({ config: config(), server }), /asked already/);
      assert.equal(server.asked.length, 1);
      assert.equal(existsSync(stored), false);
      assert.equal(existsSync(downloads), false);
    });
  }
});

test("a client that cannot ask gets the proposal and instructions, and nothing is created", async () => {
  await withHome(async ({ config, dataDir, downloads }) => {
    await assert.rejects(ensureDownloadFolder({ config: config(), server: noElicitation }), (error) => error.message.includes(downloads) && /no MCP elicitation/.test(error.message));
    assert.equal(existsSync(downloads), false);
    assert.equal(existsSync(dataDir), false);
  });
});

test("the environment setting wins over a remembered folder", async () => {
  await withHome(async ({ home, config }) => {
    await ensureDownloadFolder({ config: config(), server: person(accept()) });
    const set = config({ allowFileDownloadDir: join(home, "from-env") });
    await ensureDownloadFolder({ config: set, server: noElicitation });
    assert.equal(set.runtime.allowFileDownloadDir, join(home, "from-env"));
    assert.deepEqual(await describeDownloadFolder(set), { source: "environment", path: join(home, "from-env") });
  });
});

test("a remembered folder is checked again when it is loaded", async () => {
  await withHome(async ({ home, dataDir, config, stored }) => {
    await mkdir(dataDir, { recursive: true });
    for (const bad of [home, dataDir, "relative"]) {
      await writeFile(stored, JSON.stringify({ path: bad }));
      const state = await describeDownloadFolder(config());
      assert.equal(state.source, "none", bad);
      assert.ok(state.ignored, bad);
      const fresh = config();
      await assert.rejects(ensureDownloadFolder({ config: fresh, server: noElicitation }), /nothing was saved/);
      assert.equal(fresh.runtime.allowFileDownloadDir, undefined);
    }
    await writeFile(stored, "not json");
    assert.equal((await describeDownloadFolder(config())).source, "none");
  });
});

test("at a terminal only a typed answer chooses; no terminal asks nothing", async () => {
  await withHome(async ({ home, downloads }) => {
    const env = { PROTONMAIL_USERNAME: ADDRESS, PROTONMAIL_PASSWORD: "x", PROTONMAIL_DATA_DIR: join(home, "cli-data") };
    const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const terminal = (answer, interactive = true) => {
      const asked = [];
      return { asked, isInteractive: () => interactive, ask: async (question) => { asked.push(question); return answer; }, write: () => {} };
    };
    try {
      const piped = terminal("y", false);
      await askDownloadFolderAtTerminal("save_attachment", {}, piped);
      assert.equal(piped.asked.length, 0);
      await assert.rejects(askDownloadFolderAtTerminal("save_attachment", {}, terminal("")), /nothing was saved/);
      assert.equal(existsSync(downloads), false);
      process.env.PROTONMAIL_DATA_DIR = join(home, "cli-data-2");
      await askDownloadFolderAtTerminal("export_email", {}, terminal("y"));
      assert.equal(JSON.parse(await readFile(join(home, "cli-data-2", "download-folder.json"), "utf8")).path, downloads);
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

async function withServer(dataDir, answer, fn) {
  const conn = { host: "127.0.0.1", port: 9, secure: false, username: ADDRESS, password: "x" };
  const config = {
    smtp: conn, imap: conn, dataDir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: ADDRESS, slug: "owner-example-com", imap: conn, smtp: conn, dataDir }],
    runtime: {
      readOnly: false, allowSend: true, allowRemoteDraftSync: false, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX",
      autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false, allowEmptyFolder: false,
      restrictOutboundToSelf: false, maxInlineBytes: 40, opDelayMs: 0,
    },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  accountManager.primary().imapService.getParsedAttachment = async () => ({ id: "a1", filename: "report.pdf", contentType: "text/plain", size: 5, content: Buffer.from("hello") });
  const client = new Client({ name: "t", version: "0" }, { capabilities: answer ? { elicitation: {} } : {} });
  const asked = [];
  if (answer) client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return answer; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    await fn({ call: (name, args) => client.callTool({ name, arguments: args }), asked });
  } finally {
    await client.close();
    await server.close();
  }
}

test("through the server: the first save asks, the file lands in the answered folder, and no argument chooses it", async () => {
  await withHome(async ({ home, dataDir, downloads }) => {
    await withServer(dataDir, accept(), async ({ call, asked }) => {
      const smuggled = join(home, "smuggled");
      const args = { emailId: "INBOX::1::1", attachmentId: "a1", folder: smuggled, downloadDir: smuggled };
      const result = await call("save_attachment", args);
      assert.ok(!result.isError, result.content[0].text);
      assert.ok(result.structuredContent.outputPath.includes(join("Downloads", "Proton Mail")));
      assert.equal(await readFile(result.structuredContent.outputPath, "utf8"), "hello");
      await call("save_attachment", args);
      assert.equal(asked.length, 1);
      assert.equal(existsSync(smuggled), false);
      const doctor = await call("run_doctor", { includeSmtp: false, includeImap: false });
      assert.deepEqual(doctor.structuredContent.downloadFolder, { source: "remembered", path: downloads });
    });
  });
});

test("through the server: a client without elicitation is refused with the proposal, reading is unchanged", async () => {
  await withHome(async ({ dataDir, downloads }) => {
    await withServer(dataDir, undefined, async ({ call }) => {
      for (const [name, args] of [["save_attachment", { emailId: "INBOX::1::1", attachmentId: "a1" }], ["save_attachments", { emailId: "INBOX::1::1" }], ["export_email", { emailId: "INBOX::1::1" }], ["get_attachment_content", { emailId: "INBOX::1::1", attachmentId: "a1", saveTo: "x.txt" }]]) {
        const result = await call(name, args);
        assert.equal(result.isError, true, name);
        assert.ok(result.content[0].text.includes(downloads), `${name}: ${result.content[0].text}`);
      }
      assert.equal(existsSync(downloads), false);
    });
  });
});

test("an accept without an explicit choice sets nothing", async () => {
  const contents = [undefined, {}, { folder: "~/Elsewhere" }, { choice: "" }, { choice: "yes" }];
  for (const content of contents) {
    await withHome(async ({ config, stored, downloads }) => {
      const server = person({ action: "accept", content });
      const fresh = config();
      await assert.rejects(ensureDownloadFolder({ config: fresh, server }), /nothing was saved/);
      assert.equal(fresh.runtime.allowFileDownloadDir, undefined);
      assert.equal(existsSync(stored), false);
      assert.equal(existsSync(downloads), false);
      const schema = server.asked[0].requestedSchema;
      assert.deepEqual(schema.required, ["choice"]);
      for (const property of Object.values(schema.properties)) assert.equal("default" in property, false);
    });
  }
});

test("a choice that does not fit the path is asked again", async () => {
  await withHome(async ({ config, stored }) => {
    const server = person({ action: "accept", content: { choice: "other path" } }, { action: "accept", content: { choice: "use the proposal", folder: "~/Elsewhere" } }, { action: "cancel" });
    await assert.rejects(ensureDownloadFolder({ config: config(), server }), /nothing was saved/);
    assert.equal(server.asked.length, 3);
    assert.equal(existsSync(stored), false);
  });
});

const ignoresCase = { skip: process.platform !== "darwin" && process.platform !== "win32" };

test("another spelling of a protected folder is refused, typed or remembered", ignoresCase, async () => {
  await withHome(async ({ home, dataDir, config, stored }) => {
    await mkdir(join(home, ".ssh", "sub"), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    // .gnupg, .aws, .kube and LaunchAgents do not exist: a name that is not there yet is compared too.
    const bad = [
      ".SSH", ".Ssh/sub", ".ssh/NEW", ".GnuPG", ".AWS/x", ".KUBE", ".kube/cache", "library/launchagents",
      "Library/LaunchAgents/x", ".PROTON-MAIL-BRIDGE-CLIENT", ".Proton-Mail-Bridge-Client/new/deeper",
    ].map((name) => join(home, name));
    bad.push(home.toUpperCase(), dataDir.toUpperCase());
    for (const [index, path] of bad.entries()) {
      const fresh = { ...config(), dataDir: join(dataDir, `case-${index}`) };
      await assert.rejects(ensureDownloadFolder({ config: fresh, server: person(accept(path), { action: "cancel" }) }), /nothing was saved/, path);
      assert.equal(fresh.runtime.allowFileDownloadDir, undefined, path);
      await writeFile(stored, JSON.stringify({ path }));
      const state = await describeDownloadFolder(config());
      assert.equal(state.source, "none", path);
      assert.ok(state.ignored, path);
    }
  });
});

