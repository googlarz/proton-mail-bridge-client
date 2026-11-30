import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeAuditValue } from "../dist/tools/audit.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function withCli(fn) {
  const connections = { count: 0 };
  const listener = createServer((socket) => { connections.count += 1; socket.destroy(); });
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "audit-cli-"));
  const port = String(listener.address().port);
  const run = (args, extra = {}) => new Promise((resolve) => {
    const env = {
      PATH: process.env.PATH, HOME: dir, PROTONMAIL_USERNAME: "owner@example.com", PROTONMAIL_PASSWORD: "dummy", PROTONMAIL_IMAP_PORT: port,
      PROTONMAIL_SMTP_PORT: "9", PROTONMAIL_DATA_DIR: join(dir, "data"), PROTONMAIL_AUTO_SYNC: "false", PROTONMAIL_IDLE_WATCH: "false", ...extra,
    };
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
  });
  try { await fn({ run, connections, dataDir: join(dir, "data") }); } finally {
    await new Promise((resolve) => listener.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("cli delete-folder asks for approval like delete does: refused under require, nothing contacted", async () => {
  await withCli(async ({ run, connections }) => {
    const result = await run(["delete-folder", "Folders/Old", "--confirmed"], { PROTONMAIL_APPROVAL: "require" });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /approv/i);
    assert.equal(connections.count, 0, "the folder was not touched");
    // Without approval the command still reaches Bridge.
    await run(["delete-folder", "Folders/Old", "--confirmed"]);
    assert.ok(connections.count > 0);
  });
});

test("cli delete-folder still obeys the allowed actions and the confirmation", async () => {
  await withCli(async ({ run, connections }) => {
    assert.match((await run(["delete-folder", "Folders/Old"], { PROTONMAIL_CONFIRM_DESTRUCTIVE: "true" })).output, /Confirmation required/);
    assert.match((await run(["delete-folder", "Folders/Old", "--confirmed"], { PROTONMAIL_ALLOWED_ACTIONS: "mark_read" })).output, /delete is disabled/);
    assert.equal(connections.count, 0);
  });
});

test("a data directory first created by a CLI command is owner-only", { skip: process.platform === "win32" }, async () => {
  await withCli(async ({ run, dataDir }) => {
    await run(["drafts"]);
    assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
  });
});

test("the audit log redacts autoresponder texts, notes and comments", () => {
  const out = sanitizeAuditValue({
    bodies: { en: "SECRET-1" }, outgoingNote: "SECRET-2", comment: "SECRET-3", forwardNote: "SECRET-4", note: "SECRET-5",
    actions: { forwardNote: "SECRET-6" }, rules: [{ body: "SECRET-7" }], folder: "INBOX",
  });
  assert.doesNotMatch(JSON.stringify(out), /SECRET/);
  assert.equal(out.folder, "INBOX");
});
