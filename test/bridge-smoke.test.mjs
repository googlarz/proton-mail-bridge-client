import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Substitute only the server factory. The script still parses its real environment.
function createServer(config) {
  const drafts = new Map();
  let folder = "Projects";
  let starred = !process.env.FAIL_STAR;
  const message = { id: "in", from: [{ address: "from@example.org" }], to: [], cc: [], replyTo: [], subject: "hello" };
  const thread = { id: "t", messageIds: ["in"], messages: [{ ...message, primaryEmailId: "in" }] };
  return {
    auditService: { record() {} },
    smtpService: {
      verifyConnection() {}, close() {}, buildRawMessage() {},
      sendEmail() { console.error("SENT"); return {}; },
    },
    draftStore: {
      createDraft(d) { drafts.set(d.mode, d); return { ...d, id: d.mode }; },
      updateDraft(id) { return { ...drafts.get(id), id }; },
      markRemoteSynced(id) { return { ...drafts.get(id), id }; },
      markSent(id) { return { id }; },
      deleteDraft(id) { return { removed: drafts.delete(id) }; },
    },
    localIndexService: {
      recordSnapshot() { return {}; }, getSyncCheckpointMap() {}, runIntegrityCheck() { return { ok: true }; },
      getInboxDigest() { return {}; }, getFollowUpCandidates() { return {}; },
      getActionableThreads() { return { threads: [thread] }; }, getThreads() { return { threads: [thread] }; }, getThreadById() { return thread; },
    },
    imapService: {
      ping() {}, getEmails() { return { emails: [message] }; }, collectEmailsForIndex() { return { emails: [], folderStats: [] }; },
      waitForMailboxChanges() {}, getEmailById() { return { ...message, folder, isStarred: starred }; },
      upsertRemoteDraft() { return {}; }, listRemoteDrafts() { return { emails: [] }; },
      starEmail(_id, value) { starred = value; if (value && process.env.FAIL_STAR) throw new Error("star failed"); },
      archiveEmail() { folder = "Archive"; return { targetEmailId: "archived", targetFolder: folder }; },
      trashEmail() { folder = "Trash"; return { targetEmailId: "trashed", targetFolder: folder }; },
      restoreEmail(_id, target) { folder = target; return { targetEmailId: "restored" }; },
      searchEmails() { return { emails: process.env.FAIL_SAVE ? [message] : [] }; },
      saveAttachments({ outputPath }) {
        console.error("scratch", JSON.stringify([outputPath, config.runtime.allowFileDownloadDir]));
        throw new Error("save failed");
      },
      async disconnect() { console.error("final", folder, starred, drafts.size); },
    },
  };
}

function smoke(t, settings = {}) {
  const home = mkdtempSync(join(tmpdir(), "smoke-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const source = `export { buildConfigFromEnv } from "./config-env.js"; export ${createServer}`;
  const preload = `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, ctx, next) {
      if (url.endsWith("/dist/index.js") && !url.includes("/node_modules/")) return { shortCircuit: true, format: "module", source: ${JSON.stringify(source)} };
      return next(url, ctx);
    } });
  `;
  return spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), "dist/scripts/bridge-smoke.js"], {
    encoding: "utf8", timeout: 15000,
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "",
      PROTONMAIL_USERNAME: "smoke@example.com", PROTONMAIL_PASSWORD: "dummy", PROTONMAIL_DATA_DIR: join(home, "state"),
      PROTONMAIL_IMAP_PORT: "9", PROTONMAIL_SMTP_PORT: "9", PROTONMAIL_SMOKE_ALLOW_MUTATIONS: "true",
      PROTONMAIL_SMOKE_TEST_MAILBOX: "smoke@example.com", PROTONMAIL_SMOKE_MUTATION_EMAIL_ID: "in", ...settings },
  });
}

test("M7 mutation smoke refuses external recipients, approval gates and unconfirmed test mailboxes", (t) => {
  for (const settings of [
    { PROTONMAIL_RESTRICT_OUTBOUND_TO_SELF: "true", PROTONMAIL_SMOKE_FORWARD_TO: "other@example.org" },
    { PROTONMAIL_RESTRICT_OUTBOUND_TO_SELF: "true", PROTONMAIL_SMOKE_SELF_TO: "other@example.org" },
    { PROTONMAIL_APPROVAL: "require" }, { PROTONMAIL_MODE: "assisted" }, { PROTONMAIL_SMOKE_TEST_MAILBOX: "" },
  ]) {
    const result = smoke(t, settings);
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /SENT/);
    assert.match(result.stderr, /RESTRICT_OUTBOUND|approval|confirmation|TEST_MAILBOX/);
  }
});

test("M8 smoke preserves stars and restores the actual source folder", (t) => {
  const result = smoke(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /final Projects true 0/);
  const failed = smoke(t, { FAIL_STAR: "yes" });
  assert.match(failed.stderr, /star failed/);
  assert.match(failed.stderr, /final Projects false 0/);
});

test("M9 smoke uses an isolated download root and cleans up on failure", (t) => {
  const result = smoke(t, { FAIL_SAVE: "yes" });
  assert.match(result.stderr, /save failed/);
  const [path, allowed] = JSON.parse(result.stderr.match(/scratch (.+)/)[1]);
  assert.equal(path, allowed);
  assert.doesNotMatch(path, /[/\\]state[/\\]/);
  assert.equal(existsSync(path), false);
  assert.match(result.stderr, /final Projects true 0/);
});
