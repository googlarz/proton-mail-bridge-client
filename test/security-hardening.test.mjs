import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSchedule } from "../dist/utils/schedule-templates.js";
import { writeFileAtomic } from "../dist/utils/atomic-write.js";
import { SyncLeader } from "../dist/services/sync-leader.js";
import { readCached } from "../dist/tools/style.js";
import { AuditService } from "../dist/services/audit-service.js";
import { childProcessEnv } from "../dist/utils/child-env.js";
import { runOcr } from "../dist/utils/ocr.js";
import { readAccountPassword, readEnvValue } from "../dist/config-env.js";
import { sendSystemNotification } from "../dist/cli.js";
import { withAudit } from "../dist/index.js";

const POSIX = { skip: process.platform === "win32" ? "POSIX-only" : false };

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "hardening-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["dist/cli.js", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const schedule = { hour: 7, minute: 0, node: "/n", script: "/s", output: "/d/out.txt", username: "u@proton.me", passwordFile: "/p" };

test("scheduled output is owner-only on every POSIX scheduler", () => {
  assert.match(buildSchedule({ ...schedule, system: "launchd" }).file.content, /<key>Umask<\/key><integer>63<\/integer>/);
  assert.match(buildSchedule({ ...schedule, system: "systemd" }).body, /^UMask=0077$/m);
  assert.match(buildSchedule({ ...schedule, system: "cron" }).body, /^0 7 \* \* \* umask 077; /m);
  const systemd = buildSchedule({ ...schedule, system: "systemd", job: "brief" });
  assert.ok(!JSON.stringify(systemd).includes("${job}"));
  assert.ok(systemd.enable.includes("systemctl --user enable --now proton-mail-brief.timer"));
});

test("the default scheduled output is inside the data directory", async () => {
  const result = await runCli(["schedule", "--system", "cron"], { HOME: "/home/someone", PROTONMAIL_DATA_DIR: "" });
  assert.ok(result.out.includes("/home/someone/.proton-mail-bridge-client/proton-mail-brief.txt"), result.out + result.err);
});

function fakeSpawn(calls) {
  return (command, args) => {
    const call = { command, args, stdin: "" };
    calls.push(call);
    const child = new EventEmitter();
    child.stdin = { on() {}, end(text) { call.stdin = text; setImmediate(() => child.emit("close", 0)); } };
    if (command !== "osascript") setImmediate(() => child.emit("close", 0));
    return child;
  };
}

test("mail text never reaches a notifier's process arguments", async () => {
  const calls = [];
  const options = { publicBody: "2 new", spawn: fakeSpawn(calls) };
  await sendSystemNotification("Brief", "from alice: SECRET", { ...options, platform: "darwin" });
  await sendSystemNotification("Brief", "from alice: SECRET", { ...options, platform: "linux" });
  assert.deepEqual(calls[0].args, ["-"]);
  assert.match(calls[0].stdin, /SECRET/);
  assert.deepEqual(calls[1].args, ["Brief", "2 new"]);
});

test("a FIFO in place of the sync lock or the style cache does not hang", POSIX, async () => {
  await withDir(async (dir) => {
    execFileSync("mkfifo", [join(dir, "background-sync.lock"), join(dir, "style-profile.json")]);
    const leader = new SyncLeader(dir);
    assert.equal(leader.tryAcquire(), true);
    assert.ok((await stat(join(dir, "background-sync.lock"))).isFile());
    leader.release();
    assert.equal(await readCached(join(dir, "style-profile.json")), undefined);
  });
});

test("an atomic write never opens what is planted at the old temp name", POSIX, async () => {
  await withDir(async (dir) => {
    const path = join(dir, "state.json");
    await writeFile(join(dir, "victim"), "untouched");
    await symlink(join(dir, "victim"), `${path}.tmp`);
    await writeFileAtomic(path, "new");
    assert.equal(await readFile(path, "utf8"), "new");
    assert.equal(await readFile(join(dir, "victim"), "utf8"), "untouched");
    assert.deepEqual((await readdir(dir)).sort(), ["state.json", "state.json.tmp", "victim"]);
  });
});

test("external programs get no Bridge password", POSIX, async () => {
  assert.deepEqual(childProcessEnv({ PATH: "/bin", LC_ALL: "C", PROTONMAIL_PASSWORD: "x", PROTONMAIL_ACCOUNTS_JSON: "y", API_TOKEN: "z" }), { PATH: "/bin", LC_ALL: "C" });
  await withDir(async (dir) => {
    const program = join(dir, "ocr.sh");
    await writeFile(program, "#!/bin/sh\necho \"seen=${PROTONMAIL_PASSWORD:-none}\"\n", { mode: 0o700 });
    process.env.PROTONMAIL_PASSWORD = "hunter2";
    try {
      const png = Buffer.from("89504e470d0a1a0a00", "hex");
      assert.equal((await runOcr(program, png, ".png")).text, "seen=none");
    } finally {
      delete process.env.PROTONMAIL_PASSWORD;
    }
  });
});

test("a failing password command reports the variable and exit code, not the command or its output", POSIX, () => {
  process.env.HARDENING_SECRET_COMMAND = "echo s3cret-stderr >&2; exit 3";
  try {
    assert.throws(() => readEnvValue("HARDENING_SECRET"), (error) => error.message === "HARDENING_SECRET_COMMAND failed (exit code 3).");
  } finally {
    delete process.env.HARDENING_SECRET_COMMAND;
  }
  assert.throws(() => readAccountPassword({ passwordCommand: "echo s3cret >&2; exit 4" }, 0), (error) => /exit code 4/.test(error.message) && !error.message.includes("s3cret"));
});

test("an in-process CLI command restricts the data directory", POSIX, async () => {
  await withDir(async (dir) => {
    await chmod(dir, 0o755);
    await runCli(["create-folder", "Folders/x"], { PROTONMAIL_USERNAME: "u@proton.me", PROTONMAIL_PASSWORD: "p", PROTONMAIL_DATA_DIR: dir, PROTONMAIL_READ_ONLY: "true" });
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
  });
});

test("huge arguments and results are cut to a few KB per audit entry; undeclared arguments are not logged", async () => {
  await withDir(async (dir) => {
    const login = { host: "h", port: 1, secure: false, username: "o@example.com", password: "x" };
    const service = new AuditService({ smtp: login, imap: login, dataDir: dir, debug: false, runtime: {} });
    const emailIds = Array.from({ length: 50_000 }, (_, index) => `INBOX::1::${index}`);
    await withAudit(service, "batch_email_action", { emailIds, action: "archive", junk: "J".repeat(100) }, async () => ({ results: emailIds.map((id) => ({ id, ok: true })) }));
    const line = await readFile(join(dir, "audit.log"), "utf8");
    assert.ok(Buffer.byteLength(line) < 5000, String(line.length));
    assert.match(line, /INBOX::1::0/);
    assert.match(line, /more\]/);
    assert.ok(!line.includes("junk"));
    assert.equal((await service.verify()).ok, true);
  });
});
