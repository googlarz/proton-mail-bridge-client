import test from "node:test";
import assert from "node:assert/strict";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";

const conn = { host: "127.0.0.1", port: 1143, secure: false, username: "o@example.com", password: "x" };

// One mailbox lock per step; `search` answers the existence check, `validities` the generation of each selection.
function service({ search, validities = [1n, 1n] }) {
  const svc = new SimpleIMAPService({ smtp: conn, imap: conn, dataDir: "/nonexistent", runtime: {} });
  const deleted = [];
  let selections = 0;
  svc.withMailbox = async (_folder, _readOnly, run) => run({
    mailbox: { uidValidity: validities[selections++] },
    search: async () => search,
    messageDelete: async (set) => { deleted.push(set); return true; },
  });
  return { svc, deleted };
}

const input = { permanent: true, folder: "INBOX", resolvedUids: [1, 2] };

test("permanent bulk delete names only the messages that were there when it looked", async () => {
  const { svc, deleted } = service({ search: [1] });
  const result = await svc.bulkDelete(input);
  assert.deepEqual(deleted, ["1"]);
  assert.deepEqual([result.succeeded, result.failed], [1, 1]);
});

test("permanent bulk delete sends nothing when the look-up fails, finds nothing or the folder was rebuilt", async () => {
  for (const options of [{ search: false }, { search: [] }, { search: [1], validities: [1n, 2n] }]) {
    const { svc, deleted } = service(options);
    const result = await svc.bulkDelete(input);
    assert.deepEqual(deleted, [], JSON.stringify(options.search));
    assert.equal(result.failed, 2);
  }
});
