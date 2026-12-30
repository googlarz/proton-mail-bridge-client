import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeliveryQueueService } from "../dist/services/delivery-queue-service.js";
import { SnoozeService } from "../dist/services/snooze-service.js";

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const config = (dataDir) => ({
  dataDir,
  smtp: { username: "owner@example.com" },
  runtime: { readOnly: false, allowSend: true, allowedActions: [] },
});

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "retention-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("a send scheduled long ago keeps its failure record, and old canceled ones are dropped with their payload", async () => {
  await withDir(async (dir) => {
    const payload = { to: ["a@example.com"], subject: "s", body: "b" };
    const record = (id, extra) => ({ id, kind: "scheduled_send", createdAt: ago(45), sendAt: ago(0), payload, ...extra });
    await writeFile(join(dir, "delivery-queue.json"), JSON.stringify({ version: 1, items: {
      due: record("due", { status: "pending" }),
      canceled: record("canceled", { status: "canceled", sendAt: ago(40) }),
    } }));
    const queue = new DeliveryQueueService(config(dir), { sendEmail: async () => { throw new Error("SMTP down"); } });
    await queue.checkDue();
    const items = Object.fromEntries((await queue.list()).map((item) => [item.id, item]));
    assert.equal(items.due?.status, "failed");
    assert.ok(Date.now() - Date.parse(items.due.closedAt) < DAY);
    assert.equal(items.canceled, undefined);
  });
});

test("a snooze that fails today is kept even when it was set long ago", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, "snoozed.json"), JSON.stringify({ version: 1, items: {
      old: { id: "old", createdAt: ago(45), wakeAt: ago(0), status: "pending", originalFolder: "INBOX", currentEmailId: "INBOX::1::1", failureCount: 4 },
    } }));
    const snoozes = new SnoozeService(config(dir), { moveEmail: async () => { throw new Error("Email not found for id x"); }, getEmailById: async () => { throw new Error("Email not found"); } });
    await snoozes.checkDue();
    assert.deepEqual((await snoozes.list()).map((item) => [item.id, item.status]), [["old", "failed"]]);
  });
});

test("canceling stamps the record, so it is kept for 30 days from then", async () => {
  await withDir(async (dir) => {
    const queue = new DeliveryQueueService(config(dir), { sendEmail: async () => {} });
    const queued = await queue.enqueue({ to: ["a@example.com"], subject: "s", body: "b" }, new Date(Date.now() + 40 * DAY).toISOString(), "scheduled_send");
    await queue.cancel(queued.id);
    assert.ok(Date.now() - Date.parse((await queue.get(queued.id)).closedAt) < DAY);
  });
});
