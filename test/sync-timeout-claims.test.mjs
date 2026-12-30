import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { SnoozeService } from "../dist/services/snooze-service.js";
import { DeliveryQueueService } from "../dist/services/delivery-queue-service.js";
import { withFileLock } from "../dist/utils/file-lock.js";
import { createMessage, makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const beforeThisProcess = () => new Date(Date.now() - process.uptime() * 1000 - 60_000);

async function withBridge(t, folders, run) {
  const bridge = await startFakeBridge({ folders, mode: "starttls", certificate: makeCertificate() });
  const dataDir = await mkdtemp(join(tmpdir(), "protonmail-sync-timeout-"));
  const imap = { host: "127.0.0.1", port: bridge.port, secure: false, username: "owner@example.com", password: "secret" };
  const warnings = [];
  const service = new SimpleIMAPService(
    {
      imap,
      smtp: { ...imap, port: 9 },
      dataDir,
      debug: false,
      runtime: { readOnly: false, allowedActions: [], autoSyncFolder: "INBOX", idleWatchEnabled: false, idleMaxSeconds: 30 },
    },
    { ...quiet, warn: (message) => warnings.push(message) },
  );
  t.after(async () => {
    await service.disconnect();
    await bridge.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await run({ bridge, service, warnings, dataDir });
}

/** The service's own time limits are 30 s and more; the tests cut every one of them short. */
function shortTimeouts(service, ms) {
  const original = service.withTimeout.bind(service);
  service.withTimeout = (work, _ms, message) => original(work, ms, message);
}

for (const [name, folder, changed] of [
  ["its own folder", "INBOX", true],
  ["another folder", "Sent", false],
]) {
  test(`a flag change made while the watcher waits for the lock (${name}) does not end in a dropped connection`, async (t) => {
    const folders = { INBOX: { uidValidity: 1, messages: [createMessage(1)] }, Sent: { uidValidity: 2, messages: [createMessage(1)] } };
    await withBridge(t, folders, async ({ bridge, service, warnings }) => {
      await service.ping();
      const operation = service.withMailbox(folder, false, async (client) => {
        await sleep(300);
        await client.messageFlagsAdd("1", ["\\Flagged"], { uid: true });
        await sleep(100);
      });
      await sleep(50);
      const result = await service.waitForMailboxChanges({ folder: "INBOX", timeoutMs: 1500 });
      await operation;
      assert.deepEqual(warnings, []);
      assert.equal(bridge.state.logins, 1);
      assert.equal(result.changed, changed);
      if (!changed) assert.deepEqual(result.events, []);
    });
  });
}

test("a sync of the already selected folder sees mail that arrived since it was selected", async (t) => {
  const folders = { INBOX: { uidValidity: 1, messages: [createMessage(1), createMessage(2)] } };
  await withBridge(t, folders, async ({ service }) => {
    await service.syncEmails({ folder: "INBOX" });
    folders.INBOX.messages.push(createMessage(3));
    const [checkpoint] = (await service.syncEmails({ folder: "INBOX" })).folders;
    assert.equal(checkpoint.uidNext, 4);
    assert.equal(checkpoint.highestUid, 3);
    assert.equal(checkpoint.total, 3);
  });
});

test("an operation that times out waiting for the lock leaves the connection of the one holding it alone", async (t) => {
  await withBridge(t, { INBOX: { uidValidity: 1, messages: [createMessage(1)] } }, async ({ bridge, service }) => {
    await service.ping();
    const holder = service.withMailbox("INBOX", false, async (client) => {
      await sleep(600);
      await client.noop();
      return "done";
    });
    await sleep(50);
    await assert.rejects(
      service.withTimeout(() => service.withMailbox("INBOX", false, async () => {}), 150, "Timed out after 150ms"),
      /Timed out/,
    );
    assert.equal(await holder, "done");
    assert.equal(bridge.state.logins, 1);
  });
});

test("an operation that times out while running still drops the connection it is stuck on", async (t) => {
  await withBridge(t, { INBOX: { uidValidity: 1, messages: [] } }, async ({ service }) => {
    await assert.rejects(
      service.withTimeout(() => service.withMailbox("INBOX", false, () => sleep(600)), 150, "Timed out after 150ms"),
      /Timed out/,
    );
    assert.equal(service.isConnected(), false);
  });
});

test("a failed folder listing does not log out a connection another call has opened meanwhile", async () => {
  const service = new SimpleIMAPService({ imap: {}, smtp: {}, dataDir: "", runtime: {} }, quiet);
  let loggedOut = false;
  const healthy = { usable: true, list: async () => [], logout: async () => { loggedOut = true; }, close() {} };
  service.client = {
    usable: true,
    async list() {
      service.client = healthy;
      throw Object.assign(new Error("Connection not available"), { code: "NoConnection" });
    },
  };
  await service.getFolders(true);
  assert.equal(loggedOut, false);
  assert.equal(service.client, healthy);
});

const mutations = [
  ["delete_email", (service) => service.deleteEmail("INBOX::1")],
  ["mark as read", (service) => service.markEmailRead("INBOX::1", true)],
  ["star", (service) => service.starEmail("INBOX::1", true)],
  ["flag change", (service) => service.updateMessageFlags("INBOX::1", ["\\Answered"], [])],
  ["label add", (service) => service.updateMessageLabels("INBOX::1", ["Work"], [])],
];

for (const [name, mutate] of mutations) {
  test(`${name} that timed out waiting its turn is not carried out afterwards`, async (t) => {
    const folders = { INBOX: { uidValidity: 1, messages: [createMessage(1)] }, "Labels/Work": { uidValidity: 2, messages: [] } };
    await withBridge(t, folders, async ({ service }) => {
      await service.ping();
      shortTimeouts(service, 150);
      // label add reads the message first: hold the lock only from the write on
      let holder;
      if (name === "label add") {
        const original = service.withMailbox.bind(service);
        let calls = 0;
        service.withMailbox = (...args) => {
          if (++calls === 2) holder = original("INBOX", false, () => sleep(500));
          return original(...args);
        };
      } else {
        holder = service.withMailbox("INBOX", false, () => sleep(500));
        await sleep(50);
      }
      await mutate(service).catch(() => {});
      await holder;
      await sleep(300);
      assert.deepEqual(folders.INBOX.messages.map((m) => [m.uid, [...m.flags]]), [[1, []]]);
      assert.equal(folders["Labels/Work"].messages.length, 0);
    });
  });
}

test("a stalled event loop does not make a healthy IDLE look stuck", async (t) => {
  await withBridge(t, { INBOX: { uidValidity: 1, messages: [] } }, async ({ bridge, service, warnings }) => {
    await service.ping();
    const watching = service.waitForMailboxChanges({ folder: "INBOX", timeoutMs: 1000 });
    await sleep(300);
    const end = Date.now() + 6500;
    while (Date.now() < end);
    await watching;
    assert.deepEqual(warnings, []);
    assert.equal(bridge.state.logins, 1);
    assert.equal(service.isConnected(), true);
  });
});

test("a stall right after IDLE is told to yield does not force the connection closed", async () => {
  const warnings = [];
  const service = new SimpleIMAPService(
    { imap: {}, smtp: {}, dataDir: "", runtime: { idleMaxSeconds: 30 } },
    { ...quiet, warn: (message) => warnings.push(message) },
  );
  let stalled = false;
  service.client = {
    usable: true,
    idling: false,
    preCheck: false,
    mailbox: { exists: 0 },
    on() {},
    off() {},
    async getMailboxLock() { return { release() {} }; },
    idle() {
      return new Promise((resolve) => {
        this.preCheck = async () => {
          if (stalled) return;
          stalled = true;
          const end = Date.now() + 3500;
          while (Date.now() < end);
          setTimeout(resolve, 100);
        };
      });
    },
    logout: async () => {},
    close() {},
  };
  const watching = service.waitForMailboxChanges({ folder: "INBOX", timeoutMs: 30_000 });
  await sleep(20);
  service._pendingMailboxOps = 1;
  await watching;
  assert.deepEqual(warnings, []);
});

test("a lock left by an earlier run that had the same PID is taken over", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "protonmail-reused-pid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = join(dir, "store.json");
  await writeFile(`${store}.lock`, `${process.pid}-left-behind`);
  await utimes(`${store}.lock`, beforeThisProcess(), beforeThisProcess());
  assert.equal(await withFileLock(store, async () => "got it"), "got it");
  assert.equal(existsSync(`${store}.lock`), false);
});

test("a send or wake claimed by an earlier run with the same PID is abandoned, a fresh one is not", () => {
  for (const Service of [DeliveryQueueService, SnoozeService]) {
    const abandoned = (claimedAt) => Service.prototype.isAbandonedClaim.call({}, process.pid, claimedAt.toISOString(), Date.now());
    assert.equal(abandoned(beforeThisProcess()), true, Service.name);
    assert.equal(abandoned(new Date()), false, Service.name);
  }
});

test("a wake whose move succeeded but timed out is recognised as done on the next pass", async (t) => {
  const folders = { INBOX: { uidValidity: 1, messages: [createMessage(1)] }, "Folders/MCP-Snoozed": { uidValidity: 3, messages: [] } };
  await withBridge(t, folders, async ({ service }) => {
    const snooze = new SnoozeService(service.config, service, quiet);
    const record = await snooze.snooze("INBOX::1", new Date(Date.now() - 1000).toISOString());
    const move = service.moveEmail.bind(service);
    service.moveEmail = async (...args) => {
      service.moveEmail = move;
      await move(...args);
      throw new Error("Timed out after 30000ms moving email");
    };
    assert.deepEqual(await snooze.checkDue(), { woken: 0, failed: 1 });
    assert.deepEqual(await snooze.checkDue(), { woken: 1, failed: 0 });
    const done = await snooze.get(record.id);
    assert.equal(done.status, "woken");
    assert.match(done.currentEmailId, /^INBOX::/);
    assert.equal(folders.INBOX.messages.length, 1);
  });
});
