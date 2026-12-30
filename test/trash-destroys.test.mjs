import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { applyBatchEmailAction } from "../dist/tools/actions.js";
import { createEmailId } from "../dist/utils/helpers.js";
import { createMessage, makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";

// One Proton message can show up in several folders (a mail sent to yourself is in INBOX and in Sent). Moving a second
// copy into Trash makes Bridge take it out of Trash first, which deletes it for good. No tool may do that.

const runtime = { readOnly: false, allowSend: true, allowRemoteDraftSync: true, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX,Sent", autoSyncFull: false, autoSyncLimitPerFolder: 50, idleWatchEnabled: false, idleMaxSeconds: 30, maxInlineBytes: 40960, opDelayMs: 0 };

const certificate = makeCertificate();
if (!certificate) test.skip("openssl is not available to make a test certificate");

const SELF = "<m1@fake.bridge>";
const id = (folder, uidValidity, uid) => createEmailId(folder, uid, String(uidValidity));
const copyOf = (message, extra = {}) => ({ ...message, flags: new Set(), ...extra });

function mailbox({ trashed = false, drafts = [] } = {}) {
  const self = { ...createMessage(1), protonId: "self" };
  return {
    INBOX: { uidValidity: 7, messages: trashed ? [] : [copyOf(self), { ...createMessage(2), protonId: "other" }] },
    Sent: { uidValidity: 8, specialUse: "\\Sent", messages: [copyOf(self)] },
    Trash: { uidValidity: 9, specialUse: "\\Trash", messages: trashed ? [copyOf(self)] : [] },
    Drafts: { uidValidity: 10, specialUse: "\\Drafts", messages: drafts },
    Archive: { uidValidity: 11, specialUse: "\\Archive", messages: [] },
  };
}

async function withBridge(folders, fn, dataDir = "/tmp/trash-destroys-svc") {
  const bridge = await startFakeBridge({ folders, mode: "starttls", certificate });
  const endpoint = { host: "127.0.0.1", port: bridge.port, secure: false, username: "owner@example.com", password: "secret" };
  const service = new SimpleIMAPService({ imap: endpoint, smtp: { ...endpoint, port: 9 }, dataDir, debug: false, runtime });
  try {
    await fn({ bridge, service });
  } finally {
    await service.disconnect().catch(() => {});
    await bridge.close();
  }
}

const survives = (bridge) => {
  assert.deepEqual(bridge.state.destroyed, [], "Bridge permanently deleted a message");
  assert.equal(bridge.folders.Trash.messages.filter((m) => m.messageId === SELF).length, 1, "the message is no longer in Trash");
};

test("the fake bridge destroys a message moved into a Trash that already holds it", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    await service.withMailbox("INBOX", false, (client) => client.messageMove("1", "Trash", { uid: true }));
    await service.withMailbox("Sent", false, (client) => client.messageMove("1", "Trash", { uid: true })).catch(() => {});
    assert.deepEqual(bridge.state.destroyed, ["self"]);
  });
});

for (const [name, second] of [
  ["trash_email", (service) => service.trashEmail(id("Sent", 8, 1))],
  ["move_email", (service) => service.moveEmail(id("Sent", 8, 1), "Trash")],
]) {
  test(`${name} leaves the other copy alone when Trash already holds the message`, async () => {
    await withBridge(mailbox(), async ({ service, bridge }) => {
      await service.trashEmail(id("INBOX", 7, 1));
      const result = await second(service);
      assert.equal(result.alreadyInTarget, true);
      assert.match(result.note, /Already in Trash/);
      assert.equal(result.targetEmailId, undefined);
      assert.equal(bridge.folders.Sent.messages.length, 1);
      survives(bridge);
    });
  });
}

test("two trash_email calls for the two copies at the same time move only one", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    const results = await Promise.all([service.trashEmail(id("INBOX", 7, 1)), service.trashEmail(id("Sent", 8, 1))]);
    assert.equal(results.filter((result) => result.alreadyInTarget).length, 1);
    survives(bridge);
  });
});

test("moving a message that is in Trash into Trash does nothing", async () => {
  await withBridge(mailbox({ trashed: true }), async ({ service, bridge }) => {
    assert.equal((await service.trashEmail(id("Trash", 9, 1))).alreadyInTarget, true);
    for (const run of [
      () => service.bulkMove({ folder: "Trash", emailIds: [id("Trash", 9, 1)], targetFolder: "Trash" }),
      () => service.bulkDelete({ folder: "Trash", emailIds: [id("Trash", 9, 1)] }),
    ]) {
      const result = await run();
      assert.deepEqual([result.succeeded, result.failed, result.results[0].alreadyInTarget], [1, 0, true]);
    }
    survives(bridge);
  });
});

for (const method of ["bulkDelete", "bulkMove"]) {
  test(`${method} skips what Trash already holds, moves the rest and says which`, async () => {
    const folders = mailbox();
    await withBridge(folders, async ({ service, bridge }) => {
      await service.trashEmail(id("Sent", 8, 1));
      const result = await service[method]({ folder: "INBOX", emailIds: [id("INBOX", 7, 1), id("INBOX", 7, 2)], targetFolder: "Trash" });
      assert.deepEqual([result.succeeded, result.failed], [2, 0]);
      assert.deepEqual(result.results.map((entry) => Boolean(entry.alreadyInTarget)), [true, false]);
      assert.equal(bridge.folders.Trash.messages.length, 2);
      survives(bridge);
    });
  });
}

test("batch_email_action with the two ids of one message trashes it once", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    const result = await applyBatchEmailAction(service, [], { emailIds: [id("INBOX", 7, 1), id("Sent", 8, 1)], action: "trash", continueOnError: true });
    assert.equal(result.failed, 0);
    assert.equal(result.results[1].result.alreadyInTarget, true);
    survives(bridge);
  });
});

for (const [method, args] of [["deleteThread", {}], ["moveThread", { destination: "Trash" }]]) {
  for (const acrossFolders of [false, true]) {
    test(`${method} of a self-sent mail (acrossFolders: ${acrossFolders}) does not destroy it`, async () => {
      await withBridge(mailbox(), async ({ service, bridge }) => {
        const result = await service[method]({ messageId: SELF, acrossFolders, ...args });
        assert.equal(result[method === "deleteThread" ? "deleted" : "moved"], 1);
        assert.equal(result.alreadyInTarget, 1);
        assert.equal(result.errors, undefined);
        assert.match(result.note, /Already in Trash/);
        survives(bridge);
      });
    });
  }
}

test("delete_thread across folders does not destroy the copy that is already in Trash", async () => {
  await withBridge(mailbox({ trashed: true }), async ({ service, bridge }) => {
    const result = await service.deleteThread({ messageId: SELF, acrossFolders: true });
    assert.deepEqual([result.deleted, result.alreadyInTarget], [0, 2]);
    survives(bridge);
  });
});

test("Drafts is protected the same way", async () => {
  const draft = { ...createMessage(1), protonId: "draft" };
  await withBridge(mailbox({ drafts: [draft] }), async ({ service, bridge }) => {
    assert.equal((await service.moveEmail(id("Drafts", 10, 1), "Drafts")).alreadyInTarget, true);
    assert.deepEqual(bridge.state.destroyed, []);
    assert.equal(bridge.folders.Drafts.messages.length, 1);
  });
});

test("after a move with an unknown outcome the other copy is not moved in the same operation", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    const withMailbox = service.withMailbox.bind(service);
    let lost = false;
    service.withMailbox = (folder, readOnly, action) =>
      withMailbox(folder, readOnly, async (client) => {
        if (lost || readOnly) return action(client);
        const real = client.messageMove;
        client.messageMove = async () => { lost = true; throw new Error("connection lost"); };
        try {
          return await action(client);
        } finally {
          client.messageMove = real;
        }
      });
    const result = await service.deleteThread({ messageId: SELF });
    assert.deepEqual([result.deleted, result.notDeleted], [0, 2]);
    assert.match(result.errors.join(" "), /earlier move of the same message/);
    assert.equal(bridge.folders.Trash.messages.length, 0);
  });
});

test("an unknown id is still reported as not found when the target is Trash", async () => {
  await withBridge(mailbox(), async ({ service }) => {
    await assert.rejects(service.trashEmail(id("INBOX", 7, 99)), /not found/);
  });
});

const noId = () => {
  const folders = mailbox();
  for (const folder of [folders.INBOX, folders.Sent]) folder.messages.filter((m) => m.protonId === "self").forEach((m) => { m.messageId = null; });
  return folders;
};
const trashed = (bridge) => bridge.folders.Trash.messages.filter((m) => m.protonId === "self").length;

test("a message without a Message-ID is matched by size, date, subject and sender", async () => {
  await withBridge(noId(), async ({ service, bridge }) => {
    await service.trashEmail(id("INBOX", 7, 1));
    assert.equal((await service.trashEmail(id("Sent", 8, 1))).alreadyInTarget, true);
    assert.deepEqual(bridge.state.destroyed, []);
    assert.equal(trashed(bridge), 1);
  });
});

test("when Trash answers with fewer messages than it lists, nothing is moved there", async () => {
  const folders = mailbox({ trashed: true });
  folders.Trash.hideFromFetch = new Set([1]);
  await withBridge(folders, async ({ service, bridge }) => {
    await assert.rejects(service.trashEmail(id("Sent", 8, 1)), /0 of 1 messages in Trash could be read, so nothing was moved/);
    assert.equal((await service.bulkDelete({ folder: "Sent", emailIds: [id("Sent", 8, 1)] })).failed, 1);
    survives(bridge);
    assert.equal(bridge.folders.Sent.messages.length, 1);
  });
});

test("a copy that cannot be confirmed to be the same message is reported as not moved", async () => {
  const folders = mailbox({ trashed: true });
  folders.Trash.messages[0].source = Buffer.concat([folders.Trash.messages[0].source, Buffer.from("more\r\n")]);
  await withBridge(folders, async ({ service, bridge }) => {
    await assert.rejects(service.trashEmail(id("Sent", 8, 1)), /Not moved: .*cannot be confirmed/);
    for (const method of ["bulkDelete", "bulkMove"]) {
      const result = await service[method]({ folder: "Sent", emailIds: [id("Sent", 8, 1)], targetFolder: "Trash" });
      assert.deepEqual([result.succeeded, result.failed], [0, 1]);
      assert.match(result.results[0].error, /cannot be confirmed/);
    }
    // Same sender and subject, so a thread action may go on; the guard still refuses the unconfirmed copy.
    const thread = await service.deleteThread({ messageId: SELF, acrossFolders: true });
    assert.match(thread.errors.join(" "), /cannot be confirmed/);
    survives(bridge);
    assert.equal(bridge.folders.Sent.messages.length, 1);
  });
});

const loseFirstMove = (service) => {
  const withMailbox = service.withMailbox.bind(service);
  let lost = false;
  service.withMailbox = (folder, readOnly, action) =>
    withMailbox(folder, readOnly, async (client) => {
      if (lost || readOnly) return action(client);
      const real = client.messageMove;
      client.messageMove = async () => { lost = true; throw new Error("connection lost"); };
      try {
        return await action(client);
      } finally {
        client.messageMove = real;
      }
    });
};

test("after a move with an unknown outcome a later call does not move another copy", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    loseFirstMove(service);
    await assert.rejects(service.trashEmail(id("INBOX", 7, 1)), /connection lost/);
    await assert.rejects(service.trashEmail(id("Sent", 8, 1)), /earlier move of the same message/);
    const bulk = await service.bulkDelete({ folder: "Sent", emailIds: [id("Sent", 8, 1)] });
    assert.match(bulk.results[0].error, /earlier move of the same message/);
    assert.equal(bridge.folders.Trash.messages.length, 0);
    // The first move completed after all: Trash now holds it, so the other copy is simply left alone.
    bridge.folders.Trash.messages.push(copyOf(bridge.folders.INBOX.messages[0], { uid: 1 }));
    assert.equal((await service.trashEmail(id("Sent", 8, 1))).alreadyInTarget, true);
    survives(bridge);
  });
});

const fullReads = (bridge) => bridge.state.commands.filter((command) => /^UID FETCH 1:\* .*ENVELOPE/i.test(command)).length;

test("Trash is read in full once per operation, and kept while nothing is moved there", async () => {
  const folders = mailbox();
  folders.INBOX.messages = [1, 2, 3, 4, 5].map((uid) => ({ ...createMessage(uid), protonId: `p${uid}` }));
  folders.Trash.messages = [{ ...createMessage(50), protonId: "old" }];
  await withBridge(folders, async ({ service, bridge }) => {
    await service.bulkDelete({ folder: "INBOX", emailIds: [1, 2, 3].map((uid) => id("INBOX", 7, uid)) });
    assert.equal(bridge.folders.Trash.messages.length, 4);
    assert.equal(fullReads(bridge), 1);
    // Own moves keep the cache: only what was added since is read. Another client put a copy of 4 in Trash, so nothing is moved and the listing is kept.
    bridge.folders.Trash.messages.push(copyOf(bridge.folders.INBOX.messages[0], { uid: 80 }));
    assert.equal((await service.trashEmail(id("INBOX", 7, 4))).alreadyInTarget, true);
    assert.equal((await service.trashEmail(id("INBOX", 7, 4))).alreadyInTarget, true);
    assert.equal(fullReads(bridge), 1);
    // Taken out by someone else: read again, so the message can be trashed anew.
    bridge.folders.Trash.messages = bridge.folders.Trash.messages.filter((m) => m.protonId !== "p4");
    assert.equal((await service.trashEmail(id("INBOX", 7, 4))).alreadyInTarget, undefined);
    assert.equal(fullReads(bridge), 2);
    assert.deepEqual(bridge.state.destroyed, []);
  });
});

test("a move still waiting its turn when its call times out is never sent", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    const withMailbox = service.withMailbox.bind(service);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    service.withMailbox = (folder, readOnly, action) => (folder === "INBOX" && !readOnly ? gate.then(() => withMailbox(folder, readOnly, action)) : withMailbox(folder, readOnly, action));
    const first = service.trashEmail(id("INBOX", 7, 2));
    let late;
    await assert.rejects(service.withTimeout(() => (late = service.trashEmail(id("Sent", 8, 1))), 100, "too slow"), /too slow/);
    release();
    await first.catch(() => {});
    await assert.rejects(late, /already timed out/);
    assert.equal(bridge.folders.Sent.messages.length, 1);
    assert.equal(trashed(bridge), 0);
  });
});

test("bulkDelete bounds its wait", async () => {
  await withBridge(mailbox(), async ({ service }) => {
    const withTimeout = service.withTimeout.bind(service);
    const bounded = [];
    service.withTimeout = (work, ms, message) => { bounded.push(message); return withTimeout(work, ms, message); };
    for (const permanent of [false, true]) {
      bounded.length = 0;
      // Each round needs a message that is still there: a UID the look-up does not find is not sent a delete.
      await service.bulkDelete({ folder: "INBOX", emailIds: [id("INBOX", 7, permanent ? 1 : 2)], permanent });
      assert.ok(bounded.some((message) => /deleting uid set|moving uid set/.test(message)), `permanent: ${permanent}`);
    }
  });
});

test("trash, restore, trash again moves the message again", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    const first = await service.trashEmail(id("INBOX", 7, 2));
    const back = await service.restoreEmail(first.targetEmailId, "INBOX");
    assert.equal((await service.trashEmail(back.targetEmailId)).alreadyInTarget, undefined);
    assert.equal(bridge.folders.Trash.messages.filter((m) => m.protonId === "other").length, 1);
    assert.deepEqual(bridge.state.destroyed, []);
  });
});

test("Trash is not cached while its STATUS count disagrees with its SEARCH", async () => {
  await withBridge(mailbox({ trashed: true }), async ({ service, bridge }) => {
    const withMailbox = service.withMailbox.bind(service);
    let behind = 1;
    service.withMailbox = (folder, readOnly, action) =>
      withMailbox(folder, readOnly, async (client) => {
        const real = client.status.bind(client);
        client.status = async (...args) => {
          const status = await real(...args);
          return { ...status, messages: status.messages - behind };
        };
        try {
          return await action(client);
        } finally {
          delete client.status;
        }
      });
    assert.equal((await service.trashEmail(id("Sent", 8, 1))).alreadyInTarget, true);
    // Someone else swaps the message for a newer one, and STATUS has caught up: the stale count plus one adds up.
    bridge.folders.Trash.messages = [{ ...createMessage(80), protonId: "new" }];
    behind = 0;
    assert.equal((await service.trashEmail(id("Sent", 8, 1))).alreadyInTarget, undefined);
    assert.equal(bridge.folders.Trash.messages.length, 2);
  });
});

test("a lost move is forgotten a few minutes after its connection closed, not before", async (t) => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    loseFirstMove(service);
    await assert.rejects(service.trashEmail(id("INBOX", 7, 1)), /connection lost/);
    const now = Date.now.bind(Date);
    let ahead = 10 * 60_000;
    t.mock.method(Date, "now", () => now() + ahead);
    // The connection is still open, so the move may still complete on it.
    await assert.rejects(service.trashEmail(id("INBOX", 7, 1)), /earlier move of the same message/);
    ahead = 0;
    await service.disconnect();
    await assert.rejects(service.trashEmail(id("INBOX", 7, 1)), /earlier move of the same message/);
    ahead = 10 * 60_000;
    await service.trashEmail(id("INBOX", 7, 1));
    assert.equal(trashed(bridge), 1);
    survives(bridge);
  });
});

test("an unwritable data directory does not stop moves into Trash", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "trash-destroys-ro-"));
  try {
    await chmod(dataDir, 0o500);
    await withBridge(mailbox(), async ({ service, bridge }) => {
      await service.trashEmail(id("INBOX", 7, 1));
      assert.equal(trashed(bridge), 1);
    }, dataDir);
  } finally {
    await chmod(dataDir, 0o700);
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a move-guard lock left for minutes is taken over even if its PID is alive", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "trash-destroys-lock-"));
  try {
    const lock = join(dataDir, "move-guard.lock");
    await mkdir(dataDir, { recursive: true });
    await writeFile(lock, `${process.ppid}-left-behind`);
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(lock, old, old);
    await withBridge(mailbox(), async ({ service, bridge }) => {
      await service.trashEmail(id("INBOX", 7, 1));
      assert.equal(trashed(bridge), 1);
    }, dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// Anyone can send a mail carrying the Message-ID of one you have; a thread addressed by it would take both.
const impostor = (where) => {
  const folders = mailbox();
  folders.Spam = { uidValidity: 12, specialUse: "\\Junk", messages: [] };
  const spam = createMessage(9, { subject: "You won", from: "x@evil.example" });
  folders[where].messages.push({ ...spam, protonId: "spam", messageId: SELF, source: Buffer.from(spam.source.toString().replace(spam.messageId, SELF)) });
  return folders;
};

const held = (bridge) => JSON.stringify(Object.values(bridge.folders).map((folder) => folder.messages.map((m) => [m.uid, [...m.flags]])));

for (const where of ["Spam", "INBOX"]) {
  for (const acrossFolders of [false, true]) {
    test(`destructive thread actions leave a Message-ID that a mail in ${where} reuses alone (acrossFolders: ${acrossFolders})`, async () => {
      await withBridge(impostor(where), async ({ service, bridge }) => {
        const before = held(bridge);
        const thread = { messageId: SELF, acrossFolders };
        for (const run of [
          () => service.deleteThread({ ...thread, permanent: true }),
          () => service.deleteThread(thread),
          () => service.deleteThread({ ...thread, dryRun: true }),
          () => service.moveThread({ ...thread, destination: "Trash" }),
          () => service.moveThread({ ...thread, destination: "Spam" }),
          () => service.flagThread({ ...thread, flagsToAdd: ["\\Deleted"] }),
        ]) {
          await assert.rejects(run(), /Nothing was changed: 2 different messages carry the Message-ID/);
        }
        assert.equal(held(bridge), before);
        assert.deepEqual(bridge.state.destroyed, []);
        // What can be undone goes through.
        assert.equal((await service.flagThread({ ...thread, flagsToAdd: ["\\Seen"] })).notAffected, 0);
        assert.equal((await service.moveThread({ ...thread, destination: "Archive" })).notMoved, 0);
      });
    });
  }
}

// A post to a mailing list: the Sent copy, and the list's echo in INBOX with a tag, a footer and a later arrival.
const listEcho = () => {
  const folders = mailbox();
  const echo = createMessage(1, { subject: "[dev] Mail 1", body: "Body of mail 1\r\n-- \r\ndev list\r\n", date: new Date(Date.UTC(2026, 2, 24, 11)) });
  folders.INBOX.messages = [{ ...echo, protonId: "echo" }];
  return folders;
};
// The same mail delivered directly and through a group alias.
const aliased = () => {
  const folders = mailbox();
  const second = createMessage(1, { headers: { "Delivered-To": "group@example.com" }, date: new Date(Date.UTC(2026, 2, 24, 10, 1, 9)) });
  folders.INBOX.messages = [{ ...createMessage(1), protonId: "direct" }, { ...second, uid: 4, protonId: "alias" }];
  folders.Sent.messages = [];
  return folders;
};

for (const [name, folders] of [["a mailing-list echo", listEcho], ["a second delivery through an alias", aliased]]) {
  test(`thread actions act on ${name}`, async () => {
    await withBridge(folders(), async ({ service, bridge }) => {
      const thread = { messageId: SELF };
      assert.equal((await service.deleteThread({ ...thread, dryRun: true })).deleted, 2);
      assert.equal((await service.flagThread({ ...thread, flagsToAdd: ["\\Seen"] })).affected, 2);
      assert.equal((await service.moveThread({ ...thread, destination: "Archive" })).moved, 2);
      const gone = await service.deleteThread({ ...thread, acrossFolders: true, permanent: true });
      assert.equal(gone.deleted, 2);
      assert.deepEqual(bridge.state.destroyed, []);
    });
  });
}

test("a thread action that keeps the mail opens only INBOX and Sent", async () => {
  const folders = mailbox();
  folders["Folders/Other"] = { uidValidity: 20, messages: [] };
  await withBridge(folders, async ({ service, bridge }) => {
    await service.flagThread({ messageId: SELF, flagsToAdd: ["\\Seen"] });
    await service.moveThread({ messageId: SELF, destination: "Archive", dryRun: true });
    assert.equal(bridge.state.commands.some((command) => /^(?:SELECT|EXAMINE) .*(?:Trash|Drafts|Folders)/i.test(command)), false);
    await service.deleteThread({ messageId: SELF, dryRun: true });
    assert.equal(bridge.state.commands.some((command) => /^(?:SELECT|EXAMINE) .*Folders\/Other/i.test(command)), true);
  });
});

test("copies that could not be read to be compared make the search incomplete, not the messages different", async () => {
  const folders = listEcho();
  folders.Sent.hideFromFetch = new Set([1]);
  await withBridge(folders, async ({ service, bridge }) => {
    const before = held(bridge);
    for (const run of [
      () => service.deleteThread({ messageId: SELF }),
      () => service.deleteThread({ messageId: SELF, permanent: true }),
      () => service.moveThread({ messageId: SELF, destination: "Trash" }),
    ]) {
      const result = await run();
      assert.equal(result.incomplete, true);
      assert.match(result.searchErrors[0], /could not all be read and compared/);
    }
    assert.equal(held(bridge), before);
  });
});

test("a scan that runs out of time after reading both copies compares them", async (t) => {
  const folders = listEcho();
  folders.Archive.messages = [];
  await withBridge(folders, async ({ service }) => {
    const now = Date.now.bind(Date);
    let ahead = 0;
    t.mock.method(Date, "now", () => now() + ahead);
    const withMailbox = service.withMailbox.bind(service);
    let opened = 0;
    service.withMailbox = async (folder, readOnly, action) => {
      const result = await withMailbox(folder, readOnly, action);
      if (readOnly && ++opened === 2) ahead = 41_000;
      return result;
    };
    const preview = await service.deleteThread({ messageId: SELF, dryRun: true });
    assert.equal(preview.incomplete, true);
    assert.equal(preview.deleted, 2);
    assert.match(preview.searchErrors[0], /timed out/);
  });
});

// Delivered or imported twice: two messages, alike in everything the guard can read.
const twins = () => {
  const folders = mailbox();
  const message = createMessage(3);
  folders.INBOX.messages = [{ ...copyOf(message), protonId: "a" }, { ...copyOf(message), uid: 4, protonId: "b" }];
  return folders;
};

for (const method of ["bulkDelete", "bulkMove"]) {
  test(`${method} reports the second of two identical messages as not moved, then and afterwards`, async () => {
    await withBridge(twins(), async ({ service, bridge }) => {
      const result = await service[method]({ folder: "INBOX", emailIds: [id("INBOX", 7, 3), id("INBOX", 7, 4)], targetFolder: "Trash" });
      assert.deepEqual([result.succeeded, result.failed], [1, 1]);
      assert.match(result.results[1].error, /Not moved: it stays in INBOX/);
      await assert.rejects(service.trashEmail(id("INBOX", 7, 4)), /Not moved: it stays in INBOX/);
      assert.deepEqual([bridge.folders.INBOX.messages.length, bridge.folders.Trash.messages.length], [1, 1]);
      assert.deepEqual(bridge.state.destroyed, []);
    });
  });
}

test("delete_thread reports the second of two identical messages as not deleted", async () => {
  await withBridge(twins(), async ({ service, bridge }) => {
    const result = await service.deleteThread({ messageId: "<m3@fake.bridge>" });
    assert.deepEqual([result.deleted, result.notDeleted, result.alreadyInTarget], [1, 1, undefined]);
    assert.match(result.errors[0], /Not moved: it stays in INBOX/);
    assert.deepEqual(bridge.state.destroyed, []);
  });
});

const five = () => {
  const folders = mailbox();
  folders.INBOX.messages = [1, 2, 3, 4, 5].map((uid) => ({ ...createMessage(uid), protonId: `p${uid}` }));
  folders.Trash.messages = [{ ...createMessage(50), protonId: "old" }];
  return folders;
};

test("batch_email_action reads Trash in full once, not once for every message", async () => {
  await withBridge(five(), async ({ service, bridge }) => {
    const result = await applyBatchEmailAction(service, [], { emailIds: [1, 2, 3].map((uid) => id("INBOX", 7, uid)), action: "trash", continueOnError: true });
    assert.equal(result.failed, 0);
    assert.equal(bridge.folders.Trash.messages.length, 4);
    assert.equal(fullReads(bridge), 1);
  });
});

test("after our own move, a STATUS that lags behind it makes Trash be read again", async () => {
  await withBridge(mailbox(), async ({ service, bridge }) => {
    const withMailbox = service.withMailbox.bind(service);
    let stale;
    service.withMailbox = (folder, readOnly, action) =>
      withMailbox(folder, readOnly, async (client) => {
        const real = client.status.bind(client);
        client.status = async (path, query) => (path === "Trash" && query.messages ? (stale ??= await real(path, query)) : real(path, query));
        try {
          return await action(client);
        } finally {
          delete client.status;
        }
      });
    await service.trashEmail(id("INBOX", 7, 1));
    assert.equal((await service.trashEmail(id("Sent", 8, 1))).alreadyInTarget, true);
    survives(bridge);
  });
});

test("a message we moved into Trash and someone took out again is moved there anew", async () => {
  await withBridge(five(), async ({ service, bridge }) => {
    await service.trashEmail(id("INBOX", 7, 1));
    // Put back in INBOX elsewhere, while something else landed in Trash: the counts add up as if nothing left.
    bridge.folders.Trash.messages = [bridge.folders.Trash.messages[0], { ...createMessage(60), uid: 90, protonId: "new" }];
    bridge.folders.INBOX.messages.push({ ...createMessage(1), uid: 30, protonId: "p1" });
    assert.equal((await service.trashEmail(id("INBOX", 7, 30))).alreadyInTarget, undefined);
    assert.equal(bridge.folders.Trash.messages.length, 3);
    assert.deepEqual(bridge.state.destroyed, []);
  });
});
