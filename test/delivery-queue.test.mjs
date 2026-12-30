import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DeliveryQueueService } from "../dist/services/delivery-queue-service.js";
import { DraftStoreService } from "../dist/services/draft-store-service.js";

function createConfig(dataDir) {
  return {
    smtp: { host: "127.0.0.1", port: 1025, secure: false, username: "owner@example.com", password: "secret" },
    imap: { host: "127.0.0.1", port: 1143, secure: false, username: "owner@example.com", password: "secret" },
    dataDir,
    debug: false,
    cacheEnabled: true,
    analyticsEnabled: true,
    autoSync: false,
    syncInterval: 5,
    runtime: {
      readOnly: false,
      allowSend: true,
      allowRemoteDraftSync: true,
      allowedActions: [],
      startupSync: false,
      autoSyncFolder: "INBOX",
      autoSyncFull: false,
      autoSyncLimitPerFolder: 25,
      idleWatchEnabled: false,
      idleMaxSeconds: 30,
      confirmDestructive: false,
      allowEmptyFolder: false,
      restrictOutboundToSelf: false,
      allowFileDownloadDir: undefined,
      maxInlineBytes: 40960,
      opDelayMs: 0,
    },
  };
}

function fakeSmtp(behavior = "succeed") {
  return {
    sent: [],
    async sendEmail(payload) {
      this.sent.push(payload);
      if (behavior === "fail") {
        throw new Error("SMTP send failed");
      }
      return { messageId: `<sent-${this.sent.length}@example.com>`, accepted: payload.to, rejected: [] };
    },
  };
}

async function withTempDir(fn) {
  const dataDir = await mkdtemp(join(tmpdir(), "protonmail-delivery-queue-test-"));
  try {
    await fn(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const payload = { to: ["victim@example.com"], subject: "Hello", body: "test body" };

test("enqueue persists a pending item and list() returns it", async () => {
  await withTempDir(async (dataDir) => {
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() + 60_000).toISOString(), "scheduled_send");

    assert.equal(record.status, "pending");
    const items = await queue.list();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, record.id);
    assert.equal(smtp.sent.length, 0, "not due yet, must not have sent");
  });
});

test("checkDue sends items whose sendAt has already passed, and only once", async () => {
  await withTempDir(async (dataDir) => {
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "undo_send");

    const result = await queue.checkDue();
    assert.equal(result.sent, 1);
    assert.equal(smtp.sent.length, 1);

    const after = await queue.get(record.id);
    assert.equal(after.status, "sent");
    assert.ok(after.sentAt);
    assert.ok(after.sentMessageId);

    // Second call must not re-send an already-sent item.
    await queue.checkDue();
    assert.equal(smtp.sent.length, 1);
  });
});

test("checkDue leaves future items alone", async () => {
  await withTempDir(async (dataDir) => {
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    await queue.enqueue(payload, new Date(Date.now() + 3_600_000).toISOString(), "scheduled_send");

    const result = await queue.checkDue();
    assert.equal(result.sent, 0);
    assert.equal(smtp.sent.length, 0);
  });
});

test("cancel marks a pending item canceled and checkDue skips it", async () => {
  await withTempDir(async (dataDir) => {
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "undo_send");

    const cancelResult = await queue.cancel(record.id);
    assert.equal(cancelResult.canceled, true);

    await queue.checkDue();
    assert.equal(smtp.sent.length, 0, "canceled item must never be sent");

    const after = await queue.get(record.id);
    assert.equal(after.status, "canceled");
  });
});

test("cancel on an already-sent item reports canceled: false without changing status", async () => {
  await withTempDir(async (dataDir) => {
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "undo_send");
    await queue.checkDue();

    const cancelResult = await queue.cancel(record.id);
    assert.equal(cancelResult.canceled, false);
    assert.equal(cancelResult.status, "sent");
  });
});

test("checkDue marks an item failed (not stuck pending) when the send throws", async () => {
  await withTempDir(async (dataDir) => {
    const smtp = fakeSmtp("fail");
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "undo_send");

    const result = await queue.checkDue();
    assert.equal(result.failed, 1);

    const after = await queue.get(record.id);
    assert.equal(after.status, "failed");
    assert.ok(after.failureReason);
  });
});

test("a queue reopened against the same dataDir sees items persisted by a prior instance", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    const smtp1 = fakeSmtp();
    const queue1 = new DeliveryQueueService(config, smtp1);
    const record = await queue1.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "scheduled_send");

    // New instance, same dataDir — simulates catch-up on server restart.
    const smtp2 = fakeSmtp();
    const queue2 = new DeliveryQueueService(config, smtp2);
    const result = await queue2.checkDue();

    assert.equal(result.sent, 1);
    assert.equal(smtp2.sent.length, 1);
    const after = await queue2.get(record.id);
    assert.equal(after.status, "sent");
  });
});

// Regression: cancel() racing an in-flight send must never report
// canceled:true for an email that actually goes out, and the item must never
// be sent twice by an overlapping checkDue() pass.
test("cancel() called while checkDue() is mid-send does not report canceled:true and does not stop the send", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    let releaseSend;
    const smtp = {
      sent: [],
      async sendEmail(p) {
        // Block until the test explicitly lets the send proceed, giving
        // cancel() a real window to race against the in-flight send.
        await new Promise((resolve) => { releaseSend = resolve; });
        this.sent.push(p);
        return { messageId: "<race@example.com>", accepted: p.to, rejected: [] };
      },
    };
    const queue = new DeliveryQueueService(config, smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "undo_send");

    const checkDuePromise = queue.checkDue();
    // Wait for checkDue to reach the blocking sendEmail call (item is
    // claimed as "sending" by then).
    while (!releaseSend) await new Promise((r) => setTimeout(r, 5));

    const cancelResult = await queue.cancel(record.id);
    assert.equal(cancelResult.canceled, false, "must not claim to cancel a send already in flight");
    assert.equal(cancelResult.status, "sending");

    releaseSend();
    await checkDuePromise;

    assert.equal(smtp.sent.length, 1, "the email must actually have been sent");
    const after = await queue.get(record.id);
    assert.equal(after.status, "sent", "final status must reflect reality, not a stale cancel");
  });
});

test("checkDue marks an item failed instead of sending when runtime policy forbids sending", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    config.runtime.allowSend = false;
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(config, smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "scheduled_send");

    const result = await queue.checkDue();
    assert.equal(result.failed, 1);
    assert.equal(smtp.sent.length, 0, "must not send when allowSend is false, even though it was true at enqueue time");

    const after = await queue.get(record.id);
    assert.equal(after.status, "failed");
    assert.match(after.failureReason, /policy/i);
  });
});

test("checkDue marks an item failed instead of sending when restrictOutboundToSelf blocks the recipient", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    config.runtime.restrictOutboundToSelf = true;
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(config, smtp);
    const record = await queue.enqueue(payload, new Date(Date.now() - 1_000).toISOString(), "scheduled_send");

    const result = await queue.checkDue();
    assert.equal(result.failed, 1);
    assert.equal(smtp.sent.length, 0);

    const after = await queue.get(record.id);
    assert.equal(after.status, "failed");
    assert.match(after.failureReason, /RESTRICT_OUTBOUND_TO_SELF/);
  });
});

test("a 'sending' record left over from a crashed process is never auto-resent on the next start", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    await mkdir(dataDir, { recursive: true });
    const stuckId = "stuck-item-1";
    await writeFile(
      join(dataDir, "delivery-queue.json"),
      JSON.stringify({
        version: 1,
        items: {
          [stuckId]: {
            id: stuckId,
            kind: "undo_send",
            createdAt: new Date(Date.now() - 60_000).toISOString(),
            sendAt: new Date(Date.now() - 1_000).toISOString(),
            status: "sending",
            payload,
          },
        },
      }, null, 2),
      "utf8",
    );

    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(config, smtp);
    await queue.start();
    queue.stop();
    // start() awaits recoverInterruptedSends before its catch-up checkDue,
    // but checkDue itself is fired-and-forgotten (`void`) — give it a tick.
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(smtp.sent.length, 0, "must never resend an item whose outcome is unknown");
    const after = await queue.get(stuckId);
    assert.equal(after.status, "failed");
    assert.match(after.failureReason, /restart|interrupted/i);
  });
});

test("startup recovery leaves a 'sending' record alone when its owner PID is still alive (second instance, same dataDir)", async () => {
  // Regression for: a second server process starting against a shared
  // dataDir must not stomp on a first process's live, in-flight send just
  // because it finds a "sending" record — that record's owner (another
  // process: the test runner's parent) is demonstrably alive.
  await withTempDir(async (dataDir) => {
    await mkdir(dataDir, { recursive: true });
    const liveId = "live-owner-item-1";
    await writeFile(
      join(dataDir, "delivery-queue.json"),
      JSON.stringify({
        version: 1,
        items: {
          [liveId]: {
            id: liveId,
            kind: "undo_send",
            createdAt: new Date(Date.now() - 5_000).toISOString(),
            sendAt: new Date(Date.now() - 1_000).toISOString(),
            status: "sending",
            ownerPid: process.ppid,
            claimedAt: new Date(Date.now() - 5_000).toISOString(),
            payload,
          },
        },
      }, null, 2),
      "utf8",
    );

    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    await queue.start();
    queue.stop();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(smtp.sent.length, 0, "a second instance must never resend an item owned by a live process");
    const after = await queue.get(liveId);
    assert.equal(after.status, "sending", "recovery must leave a live owner's record untouched");
  });
});

test("startup recovery still marks a 'sending' record failed when its owner PID is dead or absent", async () => {
  await withTempDir(async (dataDir) => {
    await mkdir(dataDir, { recursive: true });
    const deadPidId = "dead-owner-item-1";
    const noOwnerId = "no-owner-item-1";
    // A PID this large is extremely unlikely to correspond to a running
    // process on any real system.
    const fakeDeadPid = 999_999;
    await writeFile(
      join(dataDir, "delivery-queue.json"),
      JSON.stringify({
        version: 1,
        items: {
          [deadPidId]: {
            id: deadPidId,
            kind: "undo_send",
            createdAt: new Date(Date.now() - 5_000).toISOString(),
            sendAt: new Date(Date.now() - 1_000).toISOString(),
            status: "sending",
            ownerPid: fakeDeadPid,
            claimedAt: new Date(Date.now() - 5_000).toISOString(),
            payload,
          },
          // No ownerPid at all — a record written before this fix existed.
          [noOwnerId]: {
            id: noOwnerId,
            kind: "undo_send",
            createdAt: new Date(Date.now() - 5_000).toISOString(),
            sendAt: new Date(Date.now() - 1_000).toISOString(),
            status: "sending",
            payload,
          },
        },
      }, null, 2),
      "utf8",
    );

    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    await queue.start();
    queue.stop();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(smtp.sent.length, 0);
    assert.equal((await queue.get(deadPidId)).status, "failed");
    assert.equal((await queue.get(noOwnerId)).status, "failed");
  });
});

test("enqueue stores an optional sourceDraftId, used by send_draft to detect a still-pending scheduled send", async () => {
  // schedule_draft passes the draft's id here so send_draft can refuse to
  // fire a second, independent send for the same draft — found live: a
  // draft scheduled then immediately sent produced two separate successful
  // SMTP transactions.
  await withTempDir(async (dataDir) => {
    const queue = new DeliveryQueueService(createConfig(dataDir), fakeSmtp());
    const record = await queue.enqueue(
      payload,
      new Date(Date.now() + 60_000).toISOString(),
      "scheduled_send",
      "draft-abc-123",
    );

    assert.equal(record.sourceDraftId, "draft-abc-123");
    const items = await queue.list();
    assert.equal(items[0].sourceDraftId, "draft-abc-123");
  });
});

test("enqueue omits sourceDraftId when not given (undo_send has no source draft)", async () => {
  await withTempDir(async (dataDir) => {
    const queue = new DeliveryQueueService(createConfig(dataDir), fakeSmtp());
    const record = await queue.enqueue(payload, new Date(Date.now() + 60_000).toISOString(), "undo_send");
    assert.equal(record.sourceDraftId, undefined);
  });
});

test("checkDue prunes sent/failed records past the 30-day retention window, but keeps recent ones", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    await mkdir(dataDir, { recursive: true });
    const oldSentId = "old-sent-1";
    const oldFailedId = "old-failed-1";
    const recentSentId = "recent-sent-1";
    const thirtyOneDaysAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      join(dataDir, "delivery-queue.json"),
      JSON.stringify(
        {
          version: 1,
          items: {
            [oldSentId]: {
              id: oldSentId,
              kind: "undo_send",
              createdAt: thirtyOneDaysAgo,
              sendAt: thirtyOneDaysAgo,
              status: "sent",
              payload,
              sentAt: thirtyOneDaysAgo,
              sentMessageId: "<old@example.com>",
            },
            [oldFailedId]: {
              id: oldFailedId,
              kind: "undo_send",
              createdAt: thirtyOneDaysAgo,
              sendAt: thirtyOneDaysAgo,
              status: "failed",
              payload,
              failureReason: "old failure",
            },
            [recentSentId]: {
              id: recentSentId,
              kind: "undo_send",
              createdAt: new Date().toISOString(),
              sendAt: new Date().toISOString(),
              status: "sent",
              payload,
              sentAt: new Date().toISOString(),
              sentMessageId: "<recent@example.com>",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const queue = new DeliveryQueueService(config, fakeSmtp());
    await queue.checkDue();

    const items = await queue.list();
    const ids = items.map((item) => item.id);
    assert.ok(!ids.includes(oldSentId), "old sent record must be pruned");
    assert.ok(!ids.includes(oldFailedId), "old failed record must be pruned");
    assert.ok(ids.includes(recentSentId), "recent sent record must be kept");
  });
});

test("a second process writing the same dataDir is visible without restarting this instance (no forever-cache)", async () => {
  await withTempDir(async (dataDir) => {
    const config = createConfig(dataDir);
    const queueA = new DeliveryQueueService(config, fakeSmtp());
    const record = await queueA.enqueue(payload, new Date(Date.now() + 60_000).toISOString(), "scheduled_send");

    // Simulate a second process (e.g. the CLI) cancelling it directly on disk.
    const queueB = new DeliveryQueueService(config, fakeSmtp());
    await queueB.cancel(record.id);

    // queueA must see the cancellation on its next read, not a stale cache.
    const seenByA = await queueA.get(record.id);
    assert.equal(seenByA.status, "canceled");
  });
});

const pastSendAt = () => new Date(Date.now() - 1000).toISOString();

// A03 (audit 2.1.19): draft stored under account A, update_draft(from: B), schedule_draft
// -> queue B got A's draft id and looked for it in B's own store: claim failed and the
// send was skipped as a fake "already sent" conflict.
test("a scheduled send whose source draft lives in another account's store still sends and marks that draft sent", async () => {
  await withTempDir(async (dirA) => {
    await withTempDir(async (dirB) => {
      const storeA = new DraftStoreService(createConfig(dirA));
      const storeB = new DraftStoreService(createConfig(dirB));
      const draft = await storeA.createDraft({ to: ["x@example.com"], subject: "S", body: "b" });
      const smtp = fakeSmtp();
      const queueB = new DeliveryQueueService(createConfig(dirB), smtp);
      queueB.setDraftStore(storeB);
      queueB.setDraftStoreResolver((slug) => (slug === "a" ? storeA : undefined));
      await queueB.enqueue({ to: ["x@example.com"], subject: "S", body: "b" }, pastSendAt(), "scheduled_send", draft.id, "a");

      const result = await queueB.checkDue();
      assert.deepEqual(result, { sent: 1, failed: 0 });
      assert.equal(smtp.sent.length, 1);
      assert.equal((await storeA.getDraft(draft.id)).status, "sent");
    });
  });
});

// A04: SMTP confirmed delivery, then persisting "sent" failed; the shared catch treated
// that like a failed send, reverted the draft to "draft" and a later send_draft re-sent it.
test("a failure to persist 'sent' after confirmed SMTP delivery never reverts the draft or marks the item failed", async () => {
  await withTempDir(async (dataDir) => {
    const store = new DraftStoreService(createConfig(dataDir));
    const draft = await store.createDraft({ to: ["x@example.com"], subject: "S", body: "b" });
    const smtp = fakeSmtp();
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp);
    queue.setDraftStore(store);
    const queued = await queue.enqueue({ to: ["x@example.com"], subject: "S", body: "b" }, pastSendAt(), "scheduled_send", draft.id);

    const realSave = queue.save;
    queue.save = async function (fileStore) {
      if (Object.values(fileStore.items).some((item) => item.status === "sent")) throw new Error("disk full");
      return realSave.call(this, fileStore);
    };
    await queue.checkDue();
    queue.save = realSave;

    assert.equal(smtp.sent.length, 1);
    const record = (await queue.list()).find((item) => item.id === queued.id);
    assert.notEqual(record.status, "failed", "delivery happened, so it must not be reported as failed");
    const after = await store.getDraft(draft.id);
    assert.notEqual(after.status, "draft", "the draft must not become resendable");
    assert.equal(after.status, "sent");
  });
});

// A scheduled send that times out has an UNKNOWN outcome: the SMTP call keeps running after the
// timer wins and may still deliver. Reverting the draft to "draft" made it sendable again, so a later
// send_draft could deliver it twice. It must stay locked in "sending" instead.
test("a timed-out scheduled send leaves its draft locked, so it cannot be sent a second time", async () => {
  await withTempDir(async (dataDir) => {
    const store = new DraftStoreService(createConfig(dataDir));
    const draft = await store.createDraft({ to: ["x@example.com"], subject: "S", body: "b" });
    let delivered = 0;
    const smtp = {
      async sendEmail(payload) {
        await new Promise((resolve) => setTimeout(resolve, 250)); // slower than the 40 ms limit below
        delivered += 1;
        return { messageId: "<late@example.com>", accepted: payload.to, rejected: [] };
      },
    };
    const queue = new DeliveryQueueService(createConfig(dataDir), smtp, undefined, { sendTimeoutMs: 40 });
    queue.setDraftStore(store);
    const queued = await queue.enqueue({ to: ["x@example.com"], subject: "S", body: "b" }, pastSendAt(), "scheduled_send", draft.id);

    const result = await queue.checkDue();
    assert.equal(result.failed, 1);

    const record = (await queue.list()).find((item) => item.id === queued.id);
    assert.equal(record.status, "failed");
    assert.match(record.failureReason, /outcome is unknown/);
    assert.match(record.failureReason, /draft.*locked|locked.*draft/i);

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(delivered, 1, "the send did complete in the background");
    assert.equal((await store.getDraft(draft.id)).status, "sending", "the draft stays locked");
    await assert.rejects(store.claimForSending(draft.id), "a later send_draft must not be able to claim it");
  });
});

test("a send that fails outright (not a timeout) still returns its draft to 'draft'", async () => {
  await withTempDir(async (dataDir) => {
    const store = new DraftStoreService(createConfig(dataDir));
    const draft = await store.createDraft({ to: ["x@example.com"], subject: "S", body: "b" });
    const queue = new DeliveryQueueService(createConfig(dataDir), fakeSmtp("fail"));
    queue.setDraftStore(store);
    await queue.enqueue({ to: ["x@example.com"], subject: "S", body: "b" }, pastSendAt(), "scheduled_send", draft.id);
    await queue.checkDue();
    assert.equal((await store.getDraft(draft.id)).status, "draft");
  });
});

test("failed queue startup retries recovery before delivery and stop cancels retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withTempDir(async (dataDir) => {
    const queue = new DeliveryQueueService(createConfig(dataDir), fakeSmtp());
    let attempts = 0;
    let checks = 0;
    queue.recoverInterruptedSends = async () => {
      if (++attempts !== 2) throw new Error("lock timeout");
    };
    queue.checkDue = async () => { checks++; };
    await assert.rejects(queue.start(), /lock timeout/);
    assert.equal(checks, 0);
    const status = queue.getStatus?.();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(attempts, 2);
    assert.equal(checks, 1);
    assert.equal(status, "retrying");
    assert.equal(queue.getStatus(), "running");
    queue.stop();
    await assert.rejects(queue.start(), /lock timeout/);
    queue.stop();
    t.mock.timers.tick(60000);
    assert.equal(attempts, 3);
    assert.equal(checks, 1);
  });
});
