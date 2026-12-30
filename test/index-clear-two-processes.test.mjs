// Another server process may open the index while clear() is between removing the database and removing its
// -wal/-shm, so clear() then unlinks files the other process is using. Nothing written afterwards may be lost.
import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import fsPromises, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalIndexService } from "../dist/services/local-index-service.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const open = (dataDir) => new LocalIndexService({ dataDir, smtp: { username: "owner@example.com" }, imap: {}, runtime: {} }, quiet);
let uid = 0;
function put(service, name) {
  uid += 1;
  const at = new Date().toISOString();
  const email = { id: `INBOX::1::${name}`, folder: "INBOX", uid, seq: uid, messageId: `<${name}@x>`, subject: name, from: [], to: [], cc: [], bcc: [], replyTo: [], date: at, internalDate: at, isRead: false, isStarred: false, flags: [], hasAttachments: false, attachments: [], labels: [], references: [] };
  return service.recordSnapshot({ folders: [], emails: [email], syncedAt: at, folderStats: [], generation: service.getGeneration() });
}

if (process.env.INDEX_CHILD_DIR) {
  const service = open(process.env.INDEX_CHILD_DIR);
  process.on("message", async (name) => {
    try {
      if (name === "exit") {
        await service.close();
        process.exit(0);
      }
      await put(service, name);
      process.send({ ok: true });
    } catch (error) {
      process.send({ ok: false, error: error.message });
    }
  });
  process.send({ ok: true });
} else {
  // What Windows answers when a file is open elsewhere, simulated so that it is checked on every system.
  for (const [suffix, clears] of [["-wal", true], ["-shm", true], ["", false]]) {
    test(`clear() when Windows reports mail-index.sqlite${suffix} busy ${clears ? "still removes the rest" : "fails"}`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "clear-busy-"));
      const service = open(dir);
      const original = fsPromises.rm;
      t.after(async () => {
        fsPromises.rm = original;
        syncBuiltinESMExports();
        await service.close();
        await rm(dir, { recursive: true, force: true });
      });
      await put(service, "mail");
      const embeddings = join(dir, "mail-embeddings.bin");
      await writeFile(embeddings, "vectors");
      fsPromises.rm = async (path, options) => {
        if (String(path).endsWith(`.sqlite${suffix}`)) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        await original(path, options);
      };
      syncBuiltinESMExports();
      if (clears) {
        await service.clear();
        assert.equal(existsSync(embeddings), false);
      } else {
        await assert.rejects(service.clear(), /EBUSY/);
        assert.equal((await service.search({})).total, 1);
      }
    });
  }

  for (const first of ["child", "parent"]) {
    // Windows cannot delete a database that another process has open, so clear() fails there with EBUSY before
    // anything is removed (as it did in 2.25.4) and there is no "middle of clear()" for the child to open in.
    const skip = process.platform === "win32" && "Windows refuses to delete a database another process has open";
    test(`a second process that opens the index in the middle of clear() loses nothing (${first} writes first)`, { skip }, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "clear-two-processes-"));
      const parent = open(dir);
      const child = fork(fileURLToPath(import.meta.url), [], { env: { ...process.env, INDEX_CHILD_DIR: dir, NODE_TEST_CONTEXT: undefined } });
      const answer = () => new Promise((resolve) => child.once("message", resolve));
      const inChild = async (name) => {
        const reply = answer();
        child.send(name);
        const { ok, error } = await reply;
        assert.ok(ok, `${name}: ${error}`);
      };
      const original = fsPromises.rm;
      t.after(async () => {
        fsPromises.rm = original;
        syncBuiltinESMExports();
        const gone = new Promise((resolve) => child.once("exit", resolve));
        child.send("exit");
        await gone;
        await parent.close();
        await rm(dir, { recursive: true, force: true });
      });
      await answer();
      await inChild("before");

      let opened = 0;
      fsPromises.rm = async (path, options) => {
        await original(path, options);
        if (String(path).endsWith(".sqlite")) {
          opened += 1;
          await inChild("during");
        }
      };
      syncBuiltinESMExports();
      await parent.clear();
      assert.equal(opened, 1, "the child opened the index inside clear()");

      const writes = [["child", () => inChild("child-after")], ["parent", () => put(parent, "parent-after")]];
      if (first === "parent") writes.reverse();
      for (const [, write] of writes) await write();
      await inChild("child-again");
      await put(parent, "parent-again");

      const fresh = open(dir);
      try {
        const names = ["before", "child-after", "parent-after", "child-again", "parent-again"];
        const kept = (await fresh.getEmailsByKeys(names.map((name) => `<${name}@x>`))).map((email) => email.subject).sort();
        assert.deepEqual(kept, ["child-after", "child-again", "parent-after", "parent-again"]);
        assert.equal((await fresh.runIntegrityCheck()).integrity, "ok");
      } finally {
        await fresh.close();
      }
    });
  }
}
