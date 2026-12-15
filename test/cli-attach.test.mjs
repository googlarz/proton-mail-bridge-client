import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_SPECS, CliUsageError, commandHelpText, parseCliArgs } from "../dist/cli.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

// The repeatable --attach <file> flag: parsed as a list, accepted by the commands that compose mail, and sent to the tools as attachmentPaths.

const ATTACH_COMMANDS = ["send", "reply", "forward", "draft-create", "draft-update", "draft-reply", "draft-forward", "draft-thread-reply"];

test("--attach may be given more than once, in either spelling, and keeps the order", () => {
  const parsed = parseCliArgs(["send", "--to", "a@b.c", "--attach", "one.pdf", "--attach=two.pdf", "--attach", "three=3.txt", "--json"]);
  assert.deepEqual(parsed.lists.attach, ["one.pdf", "two.pdf", "three=3.txt"]);
  assert.equal(parsed.flags.attach, undefined);
  assert.equal(parsed.flags.to, "a@b.c");
  assert.deepEqual(parseCliArgs(["send"]).lists, {});
});

test("--attach without a value is a usage error, and other repeated flags still are", () => {
  assert.throws(() => parseCliArgs(["send", "--attach"]), CliUsageError);
  assert.throws(() => parseCliArgs(["send", "--attach", "--json"]), /--attach needs a value/);
  assert.throws(() => parseCliArgs(["send", "--attach="]), /--attach needs a value/);
  assert.throws(() => parseCliArgs(["send", "--to", "a@b.c", "--to", "d@e.f"]), /more than once/);
});

test("the compose commands list --attach in their usage and flags; the others do not accept it", () => {
  for (const command of ATTACH_COMMANDS) {
    assert.ok(COMMAND_SPECS[command].flags.includes("attach"), command);
    assert.match(COMMAND_SPECS[command].usage, /--attach <file>/, command);
    assert.match(commandHelpText(command), /--attach/, command);
  }
  for (const command of ["archive", "read", "delete", "search", "draft-send", "draft-read"]) assert.ok(!COMMAND_SPECS[command].flags.includes("attach"), command);
});

async function tempEnv(extra = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pmbc-cli-attach-")));
  const files = join(root, "files");
  await mkdir(files);
  return {
    root, files,
    env: { ...process.env, PROTONMAIL_USERNAME: "user@example.com", PROTONMAIL_PASSWORD: "dummy", PROTONMAIL_IMAP_PORT: "9", PROTONMAIL_SMTP_PORT: "9", PROTONMAIL_DATA_DIR: join(root, "data"), ...extra(files) },
  };
}

const run = (args, env, cwd) => {
  const result = spawnSync(process.execPath, [CLI, ...args], { env, cwd, encoding: "utf8", timeout: 60_000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

test("send --dry-run --attach reaches the tool as attachmentPaths: relative to where the command ran, shown with name, size and path", async () => {
  const { root, files, env } = await tempEnv((dir) => ({ PROTONMAIL_ALLOW_ATTACH_DIR: dir }));
  try {
    await writeFile(join(files, "a.txt"), "12345");
    await writeFile(join(files, "b.txt"), "1234567");
    const result = run(["send", "--to", "bob@example.com", "--subject", "S", "--body", "B", "--dry-run", "--json", "--attach", "a.txt", "--attach", join(files, "b.txt")], env, files);
    assert.equal(result.code, 0, result.stderr);
    const attachments = JSON.parse(result.stdout).structuredContent.message.attachments;
    assert.deepEqual(attachments.map((entry) => [entry.filename, entry.size]), [["a.txt", 5], ["b.txt", 7]]);
    assert.ok(attachments.every((entry) => entry.sourcePath.startsWith(files)), JSON.stringify(attachments));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("send --attach without PROTONMAIL_ALLOW_ATTACH_DIR fails and names the setting; an unknown flag on another command is refused", async () => {
  const { root, files, env } = await tempEnv(() => ({ PROTONMAIL_ALLOW_ATTACH_DIR: "" }));
  try {
    await writeFile(join(files, "a.txt"), "x");
    const failed = run(["send", "--to", "bob@example.com", "--subject", "S", "--body", "B", "--dry-run", "--attach", join(files, "a.txt")], env, files);
    assert.notEqual(failed.code, 0);
    assert.match(failed.stdout + failed.stderr, /PROTONMAIL_ALLOW_ATTACH_DIR/);
    const unknown = run(["archive", "INBOX::1", "--attach", "x"], env, files);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown flag --attach for archive/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
