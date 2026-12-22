import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise the executable and its exit codes, intercepting the SDK before it can start a server.
const mock = `
  import { Client } from "${import.meta.resolve("@modelcontextprotocol/sdk/client/index.js")}";
  Client.prototype.connect = async () => console.error("connected");
  Client.prototype.close = async () => {};
  Client.prototype.callTool = async ({ name }) => {
    console.error("called", name);
    if (name === "send_email") return { structuredContent: { queued: true, id: "q1" } };
    const status = process.env.QUEUE_STATUS;
    const items = status ? [{ id: "q1", status }] : [];
    return { content: [{ type: "text", text: JSON.stringify({ items }) }] };
  };
  const delay = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => delay(fn, ms === 2000 ? 1 : ms, ...args);
`;

function cli(args, extra = {}, preload = mock) {
  const home = mkdtempSync(join(tmpdir(), "cli-safety-"));
  try {
    return spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), "dist/cli.js", ...args], {
      encoding: "utf8", timeout: 15000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "", HOME: home, USERPROFILE: home,
        CLAUDE_DESKTOP_CONFIG_PATH: join(home, "config.json"), PROTONMAIL_CLAUDE_RUNTIME_DIR: join(home, "runtime"), ...extra },
    });
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

const send = ["send", "--to=a@example.com", "--subject=s", "--body=b"];

test("H3 malformed switches and extra arguments never connect", () => {
  for (const args of [
    ["empty-folder", "Trash", "--confirmed", "false"], [...send, "--dry-run=treu"],
    ["bulk-delete", "--from=x", "--permanent", "false"], ["draft-send", "id", "extra"],
    ["delete", "--confirmed", "false", "--id=x"], ["bulk-move", "--target-folder=x", "--from=y", "--dry-run", "false"],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 2, args.join(" ") + result.stderr);
    assert.doesNotMatch(result.stderr, /connected|called/);
  }
});

test("H4 explicit filters, selectors, limits and JSON sources cannot disappear", () => {
  for (const args of [
    ["bulk-delete", "--from", "shop", "--subject", "--folder", "--max", "--permanent", "--confirmed"],
    ...["--subject=", "--since=  ", "--folder", "--max", "--max=0", "--before"].map((flag) => ["bulk-move", "Trash", "--from=x", flag]),
    ["draft-send", "id", "--args-file"], ["draft-send", "id", "--args="], ["draft-send", "id", "--args={"],
  ]) {
    const result = cli(args);
    assert.equal(result.status, 2, args.join(" ") + result.stderr);
    assert.doesNotMatch(result.stderr, /connected|called/);
  }
});

test("M6 waiting for a queued send succeeds only on sent", () => {
  for (const status of ["sent", "failed", "canceled", "", "unexpected"]) {
    const result = cli([...send, "--wait"], { QUEUE_STATUS: status });
    assert.equal(result.status, status === "sent" ? 0 : 1, status + result.stderr);
    assert.match(result.stderr, /called list_scheduled_sends/);
    assert.match(result.stdout, /: q1/);
  }
});

test("H2 CLI install and update omit the entire environment", () => {
  const preload = `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (!url.endsWith("/scripts/install-claude-desktop.js")) return next(url, context);
      const source = 'export * from "./install-claude-desktop.js?real"; ' +
        'import { installClaudeDesktopConfig as install } from "./install-claude-desktop.js?real"; ' +
        'export const installClaudeDesktopConfig = () => install({ useRepoRuntime: true });';
      return { shortCircuit: true, format: "module", source };
    } });
  `;
  for (const command of ["install", "update"]) {
    const result = cli(["claude", command], {
      PROTONMAIL_PASSWORD: "SECRET1", PROTONMAIL_PASSWORD_COMMAND: "SECRET2",
      PROTONMAIL_ACCOUNTS_JSON: command === "update" ? "SECRET3[" : '[{"password":"SECRET3"}]',
    }, preload);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET/);
    assert.equal(JSON.parse(result.stdout).serverConfig.env, undefined);
  }
});

test("rename-folder goes through the rename_folder tool, which needs the move permission", () => {
  const result = cli(["rename-folder", "Folders/a", "Folders/b"]);
  assert.match(result.stderr, /called rename_folder/, result.stderr);
  // For real, without the mock: with "move" left out, the tool refuses before anything connects to Bridge.
  const refused = cli(["rename-folder", "Folders/a", "Folders/b"], {
    PROTONMAIL_USERNAME: "owner@example.com", PROTONMAIL_PASSWORD: "x", PROTONMAIL_ALLOWED_ACTIONS: "star",
    // Nothing listens here: a regression must not reach a Bridge running on this computer.
    PROTONMAIL_IMAP_PORT: "1", PROTONMAIL_SMTP_PORT: "1",
  }, "");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /action move is disabled/);
});
