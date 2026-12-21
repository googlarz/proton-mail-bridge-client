import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as wizard from "../dist/scripts/setup-claude-desktop.js";
import { buildClaudeDesktopServerConfig, mergeClaudeDesktopConfig, parseClaudeDesktopConfig } from "../dist/scripts/install-claude-desktop.js";
import { attachFolderProblem } from "../dist/utils/attach-folder-policy.js";
import { ensureSendAllowed } from "../dist/utils/runtime-policy.js";
import { buildConfigFromEnv } from "../dist/config-env.js";
import { resolveToolset } from "../dist/tools/definitions.js";
import { handleAttachmentTool } from "../dist/tools/attachments.js";
import { handleReadingTool } from "../dist/tools/reading.js";

const originalEnv = process.env;
test.afterEach(() => { process.env = originalEnv; });
const home = mkdtempSync(join(tmpdir(), "setup-policy-"));
test.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
const base = { HOME: home, USERPROFILE: home, PROTONMAIL_USERNAME: "me@example.com", PROTONMAIL_PASSWORD: "dummy" };

test("H1 wizard updates retain legacy and current restrictions", () => {
  const env = wizard.buildWizardEnv({ username: base.PROTONMAIL_USERNAME, password: "new", dataDir: home }, {});
  const { serverConfig, serverName } = buildClaudeDesktopServerConfig({ includeEnv: false, env });
  const merge = (servers) => mergeClaudeDesktopConfig({ mcpServers: servers }, serverName, serverConfig, wizard.NEW_INSTALL_ENV).mcpServers[serverName].env;
  for (const mode of [{}, { PROTONMAIL_MODE: "read-only" }]) {
    const old = { ...mode, PROTONMAIL_READ_ONLY: "true", PROTONMAIL_ALLOW_SEND: "false", PROTONMAIL_ALLOW_REMOTE_DRAFT_SYNC: "false", PROTONMAIL_ALLOWED_ACTIONS: "mark_read" };
    const merged = merge({ [serverName]: { env: old } });
    for (const key of Object.keys(old)) assert.equal(merged[key], old[key], key);
    assert.equal(merged.PROTONMAIL_PASSWORD, "new");
    assert.equal(merged.PROTONMAIL_MODE, mode.PROTONMAIL_MODE);
  }
  assert.equal(merge({}).PROTONMAIL_MODE, "drafts");
});

test("H5 only the matching MCPB placeholder can default a safety setting", () => {
  for (const key of ["MODE", "READ_ONLY", "ALLOW_SEND", "APPROVAL", "DELEGATION", "TOOLSET", "TOOL_TIER", "MAX_ATTACHMENT_BYTES", "INDEX_BODY_CHARS", "ALLOW_ATTACH_DIR", "ALLOW_FILE_DOWNLOAD_DIR", "DRIVE_FOLDER", "SMTP_SECURE", "CONFIRM_DESTRUCTIVE", "RESTRICT_OUTBOUND_TO_SELF"]) {
    const name = "PROTONMAIL_" + key;
    for (const value of ["${UNRESOLVED}", "${user_config.wrong}", "${user_config.mode}/extra"]) {
      process.env = { ...base, PROTONMAIL_MODE: "drafts", [name]: value };
      assert.throws(() => { buildConfigFromEnv(); resolveToolset(); }, new RegExp(name), name + value);
    }
  }
});

test("M2 malformed credential JSON reports location without parser excerpts", () => {
  const raw = '{\n"PASSWORD":SECRET_VALUE}';
  process.env = { ...base, PROTONMAIL_ACCOUNTS_JSON: raw };
  for (const [name, parse] of [["desktop.json", () => parseClaudeDesktopConfig(raw, "desktop.json")], ["PROTONMAIL_ACCOUNTS_JSON", buildConfigFromEnv]]) {
    assert.throws(parse, (error) => error.message.includes(name) && /line 2/.test(error.message) && !error.message.includes("SECRET"));
  }
});

test("M4 MCP saves and exports require opt-in before resolving any mail", async () => {
  const ctx = { config: { runtime: {} }, resolveAccountForEmailId: () => assert.fail("mail accessed") };
  for (const name of ["save_attachment", "save_attachments", "export_email"]) {
    const handle = name === "export_email" ? handleReadingTool : handleAttachmentTool;
    await assert.rejects(handle(name, { emailId: "INBOX::1", attachmentId: "a" }, ctx), /PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR/);
  }
});

test("M5 both Store config layouts and their ancestors are protected", () => {
  const localAppData = join(home, "AppData", "Local");
  const ctx = { home, localAppData, platform: "win32", dataDirs: [], appData: join(home, "Roaming") };
  const dirs = [join(localAppData, "Claude-Data", "claude_one"), join(localAppData, "Packages", "AnthropicPBC.Claude_two", "LocalCache", "Roaming", "Claude")];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "claude_desktop_config.json"), "{}");
  }
  for (const dir of [...dirs, localAppData]) assert.match(attachFolderProblem(dir, ctx) ?? "", /Claude/);
  assert.equal(attachFolderProblem(join(localAppData, "Other"), ctx), undefined);
});

test("L3 read-only blocks sends even with Allow sending enabled", () => {
  process.env = { ...base, PROTONMAIL_READ_ONLY: "true", PROTONMAIL_ALLOW_SEND: "true" };
  const { runtime } = buildConfigFromEnv();
  assert.throws(() => ensureSendAllowed(runtime), /disabled/);
  const manifest = JSON.parse(readFileSync(new URL("../mcpb/manifest.json", import.meta.url)));
  assert.doesNotMatch(manifest.user_config.read_only.description, /overrides read-only/);
});
