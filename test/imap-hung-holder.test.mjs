import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { createMessage, makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";

const certificate = makeCertificate();
const needsOpenssl = certificate ? {} : { skip: "openssl is not available to make a test certificate" };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withBridge(t, stall, run) {
  const folders = { INBOX: { uidValidity: 1, messages: [createMessage(1)] } };
  const bridge = await startFakeBridge({ folders, mode: "starttls", certificate, stall });
  const dataDir = await mkdtemp(join(tmpdir(), "imap-hung-holder-"));
  const imap = { host: "127.0.0.1", port: bridge.port, secure: false, username: "owner@example.com", password: "secret" };
  const service = new SimpleIMAPService(
    { imap, smtp: { ...imap, port: 9 }, dataDir, debug: false, runtime: { readOnly: false, allowedActions: [], autoSyncFolder: "INBOX", idleWatchEnabled: false, idleMaxSeconds: 30 } },
    quiet,
  );
  service.holderSilenceMs = 600;
  t.after(async () => {
    await service.disconnect();
    await bridge.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await run({ bridge, service });
}

test("a listing whose FETCH is never answered drops its own connection, and a waiting write goes through", needsOpenssl, async (t) => {
  let hung = false;
  const stall = (line) => {
    if (hung || !/^(UID )?FETCH/i.test(line)) return false;
    hung = true;
    return true;
  };
  await withBridge(t, stall, async ({ bridge, service }) => {
    const listing = service.getEmails({ folder: "INBOX", limit: 10 }).then(() => "answered", () => "failed");
    while (!hung) await sleep(20);
    const write = service.withTimeout(() => service.markEmailRead("INBOX::1", true), 5_000, "the write timed out");
    await write;
    assert.equal(await listing, "failed");
    assert.equal(bridge.state.logins, 2);
  });
});

test("a holder that keeps hearing from the server is left alone however long it takes", needsOpenssl, async (t) => {
  await withBridge(t, undefined, async ({ bridge, service }) => {
    await service.withMailbox("INBOX", true, async (client) => {
      for (let round = 0; round < 8; round += 1) {
        await sleep(200);
        await client.noop();
      }
    });
    assert.equal(bridge.state.logins, 1);
  });
});
