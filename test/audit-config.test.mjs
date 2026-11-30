import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildConfigFromEnv } from "../dist/config-env.js";
import { resolveToolset } from "../dist/tools/definitions.js";

// A typo in a setting must stop the start with a message that names it, instead of quietly becoming the default.

const BOOLEANS = [
  "PROTONMAIL_SMTP_SECURE", "PROTONMAIL_IMAP_SECURE", "PROTONMAIL_READ_ONLY", "PROTONMAIL_ALLOW_SEND", "PROTONMAIL_ALLOW_REMOTE_DRAFT_SYNC",
  "PROTONMAIL_AUTO_SYNC", "PROTONMAIL_IDLE_WATCH", "PROTONMAIL_CONFIRM_DESTRUCTIVE", "PROTONMAIL_ALLOW_EMPTY_FOLDER",
  "PROTONMAIL_RESTRICT_OUTBOUND_TO_SELF", "PROTONMAIL_STARTUP_SYNC", "PROTONMAIL_AUTO_SYNC_FULL", "PROTONMAIL_SHORTEN_LINKS",
  "PROTONMAIL_INDEX_ATTACHMENTS", "PROTONMAIL_EMBEDDINGS_ALLOW_REMOTE", "PROTONMAIL_DEBUG", "PROTONMAIL_ALLOW_UNSAFE_HTML",
];

function withEnv(env, fn) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("PROTONMAIL_") || key === "DEBUG") delete process.env[key];
  Object.assign(process.env, { PROTONMAIL_USERNAME: "owner@example.com", PROTONMAIL_PASSWORD: "x" }, env);
  try { return fn(); } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function stderrOf(fn) {
  const writes = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { writes.push(String(chunk)); return typeof rest.at(-1) === "function" ? rest.at(-1)() : true; };
  try { fn(); } finally { process.stderr.write = original; }
  return writes.join("");
}

test("an unrecognised boolean value aborts, naming the variable and what it accepts", () => {
  for (const name of BOOLEANS) {
    assert.throws(() => withEnv({ [name]: "ture" }, buildConfigFromEnv), new RegExp(`${name} must be one of: 1, true, yes, on, 0, false, no, off, or empty \\(got "ture"\\)`), name);
  }
});

test("every accepted boolean spelling still works, and empty or unfilled means the default", () => {
  for (const [value, expected] of [["1", true], [" TRUE ", true], ["Yes", true], ["on", true], ["0", false], ["false", false], ["NO", false], ["off", false], ["", false], ["  ", false], ["${user_config.read_only}", false]]) {
    assert.equal(withEnv({ PROTONMAIL_READ_ONLY: value }, buildConfigFromEnv).runtime.readOnly, expected, JSON.stringify(value));
  }
  for (const name of BOOLEANS) withEnv({ [name]: "false" }, buildConfigFromEnv);
  // DEBUG is shared with other tools: their values are not ours to refuse.
  assert.equal(withEnv({ DEBUG: "express:*" }, buildConfigFromEnv).debug, false);
});

test("an unknown PROTONMAIL_TOOLSET or PROTONMAIL_TOOL_TIER throws; the valid ones keep working", () => {
  assert.throws(() => withEnv({ PROTONMAIL_TOOLSET: "readr" }, resolveToolset), /PROTONMAIL_TOOLSET must be one of: full, core, reader \(got "readr"\)/);
  assert.throws(() => withEnv({ PROTONMAIL_TOOL_TIER: "cor" }, resolveToolset), /PROTONMAIL_TOOL_TIER must be one of: full, core \(got "cor"\)/);
  assert.throws(() => withEnv({ PROTONMAIL_TOOLSET: "full", PROTONMAIL_TOOL_TIER: "reader" }, resolveToolset), /PROTONMAIL_TOOL_TIER/);
  for (const [env, expected] of [
    [{}, "full"], [{ PROTONMAIL_TOOLSET: " Reader " }, "reader"], [{ PROTONMAIL_TOOL_TIER: "CORE" }, "core"], [{ PROTONMAIL_TOOL_TIER: "full" }, "full"],
    [{ PROTONMAIL_TOOLSET: "", PROTONMAIL_TOOL_TIER: "core" }, "core"], [{ PROTONMAIL_TOOLSET: "full", PROTONMAIL_TOOL_TIER: "core" }, "full"],
    [{ PROTONMAIL_TOOLSET: "${user_config.toolset}", PROTONMAIL_TOOL_TIER: "${user_config.tool_tier}" }, "full"],
  ]) assert.equal(withEnv(env, resolveToolset), expected, JSON.stringify(env));
});

test("the server exits on an unknown tool profile, with or without credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit-config-"));
  const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  try {
    for (const credentials of [{ PROTONMAIL_USERNAME: "owner@example.com", PROTONMAIL_PASSWORD: "x" }, {}]) {
      const result = spawnSync(process.execPath, [entry], { env: { PATH: process.env.PATH, HOME: dir, PROTONMAIL_DATA_DIR: join(dir, "data"), PROTONMAIL_TOOLSET: "readr", ...credentials }, input: "", encoding: "utf8", timeout: 20_000 });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /PROTONMAIL_TOOLSET must be one of/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Any readable file: startup refuses a pin it cannot read.
const PIN_FILE = fileURLToPath(import.meta.url);
const accounts = (extra) => ({ PROTONMAIL_ACCOUNTS_JSON: JSON.stringify([{ address: "two@example.com", password: "p", ...extra }]) });

test("PROTONMAIL_ACCOUNTS_JSON refuses a wrong-typed or unknown field and names it", () => {
  for (const [extra, field] of [
    [{ imapPort: "1143" }, "imapPort"], [{ smtpPort: 70000 }, "smtpPort"], [{ imapPort: 1.5 }, "imapPort"], [{ imapSecure: "false" }, "imapSecure"],
    [{ smtpSecure: 1 }, "smtpSecure"], [{ imapHost: 127 }, "imapHost"], [{ smtpPassword: null }, "smtpPassword"], [{ autoSyncFolder: ["INBOX"] }, "autoSyncFolder"],
    [{ imapport: 1143 }, "imapport"], [{ smtp_host: "bridge" }, "smtp_host"],
  ]) {
    assert.throws(() => withEnv(accounts(extra), buildConfigFromEnv), new RegExp(`PROTONMAIL_ACCOUNTS_JSON\\[0\\]\\.${field} `), field);
  }
});

test("PROTONMAIL_ACCOUNTS_JSON still takes every documented field", () => {
  const config = withEnv(accounts({
    imapHost: "bridge", imapPort: 143, imapSecure: false, imapUsername: "u", imapPassword: "i", smtpHost: "bridge", smtpPort: 25, smtpSecure: false,
    smtpUsername: "u", smtpPassword: "s", autoSyncFolder: "INBOX",
  }), buildConfigFromEnv);
  assert.deepEqual([config.accounts[1].imap.port, config.accounts[1].smtp.secure, config.accounts[1].autoSyncFolder], [143, false, "INBOX"]);
});

test("startup warns when an insecure host overrides the pinned certificate, and when remote embeddings use http", () => {
  const pinned = stderrOf(() => withEnv({ PROTONMAIL_TLS_CA_FILE: PIN_FILE, PROTONMAIL_TLS_INSECURE_HOSTS: "bridge", ...accounts({ imapHost: "bridge" }) }, buildConfigFromEnv));
  assert.match(pinned, /pinned certificate \(PROTONMAIL_TLS_CA_FILE\) is not used for this host/);
  assert.doesNotMatch(stderrOf(() => withEnv({ PROTONMAIL_TLS_CA_FILE: PIN_FILE, PROTONMAIL_TLS_INSECURE_HOSTS: "other" }, buildConfigFromEnv)), /is not used for this host/);

  const embeddings = (url) => stderrOf(() => withEnv({ PROTONMAIL_EMBEDDINGS_URL: url, PROTONMAIL_EMBEDDINGS_ALLOW_REMOTE: "true" }, buildConfigFromEnv));
  assert.match(embeddings("http://gpu.example:11434/api/embed"), /plain http/);
  assert.doesNotMatch(embeddings("https://gpu.example/api/embed"), /plain http/);
  assert.doesNotMatch(embeddings("http://127.0.0.1:11434/api/embed"), /plain http/);
});
