import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RulesService } from "../dist/services/rules-service.js";
import { handleRuleTool } from "../dist/tools/rules.js";
import { executePlan, runRulesOnNewMail } from "../dist/tools/rules-runner.js";

const ADDRESS = "owner@example.com";

function mail(n) {
  const at = new Date(Date.now() + 60_000).toISOString();
  return {
    id: `INBOX::1::${n}`, folder: "INBOX", uid: n, seq: n, messageId: `<m${n}@x>`, subject: "Hello", references: [],
    from: [{ address: "alice@example.com" }], to: [{ address: ADDRESS }], cc: [], bcc: [], replyTo: [],
    date: at, internalDate: at, isRead: false, isStarred: false, flags: [], hasAttachments: false, attachments: [], labels: [], isAutomated: false, securityLevel: "ok",
  };
}

async function withBundle(actions, fn) {
  const dir = await mkdtemp(join(tmpdir(), "rules-retry-"));
  const rulesService = new RulesService({ dataDir: dir });
  const calls = [];
  const bundle = {
    rulesService,
    account: { address: ADDRESS },
    ownAddresses: [ADDRESS],
    config: { smtp: { username: ADDRESS }, runtime: { readOnly: false, allowSend: true, allowedActions: ["archive", "mark_read"] } },
    imapService: {
      async markEmailRead(id) { calls.push(`read ${id}`); return { notApplied: [] }; },
      async archiveEmail(id) { calls.push(`archive ${id}`); return { targetFolder: "Archive" }; },
      async updateMessageLabels(id, add) { calls.push(`label ${id}`); return { added: add.map((label) => `Labels/${label}`), removed: [], notFound: [] }; },
      async findUidsByMessageId() { return []; },
      async snapshotMessages(_, uids) { return new Map(uids.map((uid) => [uid, { flags: [] }])); },
      async getMailForForward(id) { return { detail: { ...mail(1), id, text: "body" }, attachments: [] }; },
    },
    smtpService: { sendEmail: async (input) => { calls.push(`send ${input.to}`); return { accepted: input.to }; } },
    auditService: { record: async () => {} },
    eventLog: { emit: () => {} },
  };
  try {
    await rulesService.set({ name: "r", enabled: true, when: { from: ["alice@example.com"] }, actions });
    await fn(bundle, calls);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("a failed action is retried on a later sync and given up after five tries", async () => {
  await withBundle({ archive: true }, async (bundle, calls) => {
    let broken = true;
    const archive = bundle.imapService.archiveEmail;
    bundle.imapService.archiveEmail = async (id) => {
      if (broken) throw new Error("connection lost");
      return archive(id);
    };
    assert.equal((await runRulesOnNewMail(bundle, [mail(1)])).failed, 1);
    broken = false;
    // The next sync brings no new mail; the message is still owed.
    assert.equal((await runRulesOnNewMail(bundle, [])).changed, 1);
    assert.deepEqual(calls, ["archive INBOX::1::1"]);
    assert.equal(await runRulesOnNewMail(bundle, [mail(1)]), undefined);

    broken = true;
    await runRulesOnNewMail(bundle, [mail(2)]);
    for (let i = 0; i < 4; i += 1) assert.equal((await runRulesOnNewMail(bundle, [])).failed, 1);
    assert.equal(await runRulesOnNewMail(bundle, [mail(2)]), undefined);
  });
});

test("messages beyond the 200-per-run cap are done by the next run", async () => {
  await withBundle({ markRead: true }, async (bundle, calls) => {
    const emails = Array.from({ length: 205 }, (_, i) => mail(i + 1));
    await runRulesOnNewMail(bundle, emails);
    assert.equal(calls.length, 200);
    await runRulesOnNewMail(bundle, []);
    assert.equal(calls.length, 205);
    assert.equal(await runRulesOnNewMail(bundle, []), undefined);
  });
});

test("a forward over the daily limit is neither marked handled nor moved away, and is sent later", async () => {
  await withBundle({ forwardTo: ["backup@example.com"], archive: true }, async (bundle, calls) => {
    const claim = bundle.rulesService.claimForward.bind(bundle.rulesService);
    const today = bundle.rulesService.forwardsToday.bind(bundle.rulesService);
    bundle.rulesService.claimForward = async () => "limit";
    bundle.rulesService.forwardsToday = async () => 50;
    await runRulesOnNewMail(bundle, [mail(1)]);
    assert.deepEqual(calls, []);
    assert.equal(await runRulesOnNewMail(bundle, []), undefined, "waits while the day is full");
    bundle.rulesService.claimForward = claim;
    bundle.rulesService.forwardsToday = today;
    await runRulesOnNewMail(bundle, []);
    assert.deepEqual(calls, ["send backup@example.com", "archive INBOX::1::1"]);
  });
});

test("actions the server reports as not done are failures, not successes", async () => {
  await withBundle({ label: "Work", markRead: true }, async (bundle) => {
    bundle.imapService.updateMessageLabels = async () => ({ added: [], removed: [], notFound: ["Labels/Work"], failedLabels: ["Labels/Work"] });
    const run = await runRulesOnNewMail(bundle, [mail(1)]);
    assert.equal(run.changed, 0);
    assert.equal(run.failed, 1);
    assert.deepEqual(run.results[0].actions, []);
    bundle.imapService.updateMessageLabels = async () => ({ added: ["Labels/Work"], removed: [], notFound: [] });
    bundle.imapService.markEmailRead = async () => ({ notApplied: ["\\Seen"] });
    assert.equal((await runRulesOnNewMail(bundle, [])).failed, 1);
  });
});

function journalling(bundle) {
  const completed = [];
  bundle.undoJournalService = {
    begin: async () => ({ id: "undo-1" }),
    complete: async (id, items) => { completed.push(items); return { id, tool: "apply_rules", createdAt: new Date().toISOString(), status: "done", items }; },
    expiresAt: () => new Date().toISOString(),
  };
  return completed;
}

test("the undo journal does not claim a mark-read someone else had already made", async () => {
  await withBundle({ markRead: true }, async (bundle, calls) => {
    const completed = journalling(bundle);
    bundle.imapService.snapshotMessages = async () => new Map([[1, { flags: ["\\Seen"] }]]);
    const plan = [{ email: mail(1), rules: [{ id: "x", name: "x" }], markRead: true, label: [], forwardTo: [] }];
    const run = await executePlan(bundle, plan, { automatic: false, dryRun: false, limit: 10 });
    assert.deepEqual(completed[0][0].flagsAdded, undefined);
    assert.equal(run.changed, 0);
    assert.deepEqual(calls, []);
  });
});

test("a failing rules log does not leave the undo journal unfinished", async () => {
  await withBundle({ markRead: true }, async (bundle) => {
    const completed = journalling(bundle);
    bundle.rulesService.record = async () => { throw new Error("ENOSPC"); };
    const plan = [{ email: mail(1), rules: [{ id: "x", name: "x" }], markRead: true, label: [], forwardTo: [] }];
    const run = await executePlan(bundle, plan, { automatic: false, dryRun: false, limit: 10 });
    assert.equal(completed.length, 1);
    assert.equal(run.changed, 1);
    assert.match(run.warning, /rules log/);
  });
});

test("apply_rules and get_rules of a secondary account return prefixed ids", async () => {
  await withBundle({ markRead: true }, async (bundle) => {
    journalling(bundle);
    bundle.localIndexService = { search: async () => ({ emails: [mail(1)] }) };
    const ctx = { primaryBundle: {}, resolveAccountArg: () => bundle, config: bundle.config, responseSlug: () => "second" };
    bundle.auditService = { record: async () => {} };
    const run = (await handleRuleTool("apply_rules", { dryRun: false }, ctx)).structuredContent;
    assert.equal(run.results[0].id, "second::INBOX::1::1");
    assert.equal(run.undo.undoId, "second::undo-1");
    const rules = (await handleRuleTool("get_rules", {}, ctx)).structuredContent;
    assert.ok(rules.recent.every((entry) => entry.messageId.startsWith("second::")));
  });
});

test("apply_rules by hand at the forward limit reports the messages as not done", async () => {
  await withBundle({ forwardTo: ["backup@example.com"], archive: true }, async (bundle, calls) => {
    journalling(bundle);
    bundle.rulesService.claimForward = async () => "limit";
    const plan = [{ email: mail(1), rules: await bundle.rulesService.enabledRules(), label: [], forwardTo: [{ ruleId: "r", to: ["backup@example.com"] }], markRead: false, disposition: { kind: "archive" } }];
    const run = await executePlan(bundle, plan, { automatic: false, dryRun: false, limit: 10 });
    assert.deepEqual(calls, []);
    assert.equal(run.changed, 0);
    assert.equal(run.failed, 1);
    assert.match(run.results[0].error, /Not done.*forward limit/);
  });
});
