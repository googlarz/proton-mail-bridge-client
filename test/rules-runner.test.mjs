import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RulesService } from "../dist/services/rules-service.js";
import { createEmailId } from "../dist/utils/helpers.js";
import { runRulesOnNewMail } from "../dist/tools/rules-runner.js";

// A forward is claimed in the store before it is sent. If the claim itself fails (e.g. the store could not be
// replaced), nothing was sent and the message must stay unhandled so the next run retries it. A claim that
// succeeded followed by a failed send is not retried: at most once.

const ADDRESS = "owner@example.com";

function mail(n) {
  const at = new Date(Date.now() + 60_000).toISOString();
  return {
    id: `INBOX::1::${n}`, folder: "INBOX", uid: n, seq: n, messageId: `<m${n}@x>`, subject: "Hello", references: [],
    from: [{ address: "alice@example.com", name: "Alice" }], to: [{ address: ADDRESS }], cc: [], bcc: [], replyTo: [],
    date: at, internalDate: at, isRead: false, isStarred: false, flags: [], hasAttachments: false, attachments: [], labels: [], isAutomated: false, securityLevel: "ok",
  };
}

async function withBundle(fn) {
  const dir = await mkdtemp(join(tmpdir(), "rules-runner-"));
  const rulesService = new RulesService({ dataDir: dir });
  const sent = [];
  const bundle = {
    rulesService,
    ownAddresses: [ADDRESS],
    config: {
      smtp: { username: ADDRESS },
      runtime: { readOnly: false, allowSend: true, allowedActions: ["archive", "mark_read"], restrictOutboundToSelf: false },
    },
    imapService: {
      getEmailById: async (id) => ({ ...mail(1), id, text: "body", preview: "body" }),
      async getMailForForward(id) { return { detail: await this.getEmailById(id), attachments: [] }; },
    },
    smtpService: { sendEmail: async (input) => { sent.push(input.to); return { messageId: "<r@x>", accepted: input.to, rejected: [], response: "250" }; } },
    auditService: { record: async () => {} },
    eventLog: { emit: () => {} },
  };
  try {
    await rulesService.set({ name: "fwd", enabled: true, when: { from: ["alice@example.com"] }, actions: { forwardTo: ["backup@example.com"] } });
    await fn(bundle, sent);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("a failed claim leaves the message unhandled, the next run forwards it once", async () => {
  await withBundle(async (bundle, sent) => {
    const claim = bundle.rulesService.claimForward.bind(bundle.rulesService);
    let calls = 0;
    bundle.rulesService.claimForward = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error("EPERM: operation not permitted, rename");
      return claim(...args);
    };
    const emails = [mail(1)];
    const first = await runRulesOnNewMail(bundle, emails);
    assert.equal(first.failed, 1);
    assert.equal(sent.length, 0);
    const second = await runRulesOnNewMail(bundle, emails);
    assert.equal(second.failed, 0);
    assert.equal(sent.length, 1);
    assert.equal(await runRulesOnNewMail(bundle, emails), undefined, "handled now: no third forward");
    assert.equal(sent.length, 1);
  });
});

test("a claimed forward whose send fails is not retried", async () => {
  await withBundle(async (bundle, sent) => {
    let fail = true;
    bundle.smtpService.sendEmail = async (input) => {
      if (fail) throw new Error("smtp down");
      sent.push(input.to);
      return { messageId: "<r@x>", accepted: input.to, rejected: [], response: "250" };
    };
    const emails = [mail(1)];
    const first = await runRulesOnNewMail(bundle, emails);
    assert.equal(first.failed, 1);
    fail = false;
    assert.equal(await runRulesOnNewMail(bundle, emails), undefined);
    assert.equal(sent.length, 0);
  });
});

test("disabled rules can only be previewed and manual forwards need confirmation", async () => {
  await withBundle(async (bundle, sent) => {
    const { id } = await bundle.rulesService.set({ name: "disabled", enabled: false, when: { from: ["alice@example.com"] }, actions: { forwardTo: ["outside@example.org"] } });
    bundle.account = { address: ADDRESS };
    bundle.config.runtime.confirmDestructive = true;
    bundle.localIndexService = { search: async () => ({ emails: [mail(1)] }) };
    bundle.undoJournalService = { begin: async () => undefined };
    const ctx = { primaryBundle: bundle, resolveAccountArg: () => bundle, config: bundle.config };
    const { handleRuleTool } = await import("../dist/tools/rules.js");
    await assert.rejects(handleRuleTool("apply_rules", { ruleId: id, dryRun: false, confirmed: true }, ctx), /disabled|switched off/);
    await assert.rejects(handleRuleTool("apply_rules", { dryRun: false }, ctx), /Confirmation required/);
    assert.equal(sent.length, 0);
  });
});

test("manual and automatic forwards share one claim even without Message-ID", async () => {
  await withBundle(async (bundle, sent) => {
    const { executePlan } = await import("../dist/tools/rules-runner.js");
    const { planChanges } = await import("../dist/services/rules-service.js");
    bundle.undoJournalService = { begin: async () => undefined };
    const emails = [mail(1), ...["9", "10"].map((validity) => ({ ...mail(2), id: createEmailId("INBOX", 2, validity), messageId: undefined }))];
    const plan = planChanges(await bundle.rulesService.enabledRules(), emails, Date.now());
    for (const automatic of [false, false, true]) await executePlan(bundle, plan, { automatic, dryRun: false, limit: 10 });
    assert.equal(sent.length, 3);
  });
});

test("automatic rules skip missing or high full-message assessments", async () => {
  await withBundle(async (bundle, sent) => {
    await runRulesOnNewMail(bundle, [{ ...mail(1), securityLevel: undefined }, { ...mail(2), securityLevel: "high" }]);
    assert.equal(sent.length, 0);
  });
});

test("automatic rules recognize a server-specific Trash path", async () => {
  await withBundle(async (bundle) => {
    bundle.config.runtime.allowedActions.push("move");
    bundle.imapService.isTrashFolder = async (path) => path === "Bin";
    const moved = [];
    bundle.imapService.moveEmail = async (id) => { moved.push(id); return {}; };
    await bundle.rulesService.set({ name: "bin", when: { unread: true }, actions: { moveTo: "Bin" } });
    await runRulesOnNewMail(bundle, [mail(1)]);
    assert.deepEqual(moved, []);
  });
});

test("a rule forwards all 21 small attachments exactly once within the byte budget", async () => {
  await withBundle(async bundle => {
    const { SimpleIMAPService } = await import("../dist/services/simple-imap-service.js");
    const imap = new SimpleIMAPService({ ...bundle.config, imap: bundle.config.smtp });
    const attachments = Array.from({ length: 21 }, (_, i) => ({ filename: i + ".txt", content: Buffer.from([i]), contentType: "text/plain", size: 1 }));
    imap.getParsedMailDetail = async () => ({ detail: { ...mail(1), text: "body" }, parsed: { attachments } });
    bundle.imapService = imap;
    const sends = [];
    bundle.smtpService.sendEmail = async input => { sends.push(input.attachments.map(a => Buffer.from(a.content, "base64")[0])); };
    const emails = [mail(1)];
    const run = await runRulesOnNewMail(bundle, emails);
    assert.equal(run.forwarded, 1);
    assert.equal(await runRulesOnNewMail(bundle, emails), undefined);
    assert.deepEqual(sends, [attachments.map((_, i) => i)]);
    bundle.config.runtime.maxAttachmentBytes = 20;
    await assert.rejects(imap.getMailForForward(emails[0].id), /limit for one message/);
  });
});
