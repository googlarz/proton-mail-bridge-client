import test from "node:test";
import assert from "node:assert/strict";
import { mutationShortfall, syncIndex, toolResultExitCode } from "../dist/cli.js";

const result = (structuredContent) => ({ structuredContent });

test("no-ops and partial failures do not exit 0", () => {
  assert.equal(toolResultExitCode("batch_email_action", result({ failed: 0, notFound: 1, results: [{ ok: false }] })), 1);
  assert.equal(toolResultExitCode("bulk_update_flags", result({ failed: 0, notFound: 0, results: [{ ok: true, notApplied: ["\\Seen"] }] })), 1);
  assert.equal(toolResultExitCode("trash_email", result({ alreadyInTarget: true, note: "Trash already has it" })), 1);
  assert.equal(toolResultExitCode("mark_email_read", result({ isRead: true, notApplied: ["\\Seen"] })), 1);
  assert.equal(toolResultExitCode("mark_email_read", result({ isRead: true, notApplied: [] })), 0);
  assert.equal(toolResultExitCode("bulk_move", result({ failed: 0, notFound: 0, results: [{ ok: true }] })), 0);
});

test("the shortcuts say why nothing changed", () => {
  assert.equal(mutationShortfall?.({ alreadyInTarget: true, note: "Trash already has it" }), "Trash already has it");
  assert.match(mutationShortfall({ notApplied: ["\\Seen"] }), /did not change/);
  assert.equal(mutationShortfall({ targetFolder: "Trash" }), undefined);
});

test("a CLI sync reports failed folders and marks its folder list complete", async () => {
  let recorded;
  const out = await syncIndex({
    imapService: { collectEmailsForIndex: async () => ({ folders: [], emails: [], syncedAt: "2026-01-01T00:00:00.000Z", folderStats: [], complete: false, failedFolders: [{ folder: "Sent", error: "boom" }], skippedFolders: [] }) },
    localIndexService: { getSyncCheckpointMap: async () => ({}), recordSnapshot: async (input) => { recorded = input; return {}; } },
  }, {});
  assert.equal(out.complete, false);
  assert.deepEqual(out.failedFolders, [{ folder: "Sent", error: "boom" }]);
  assert.equal(recorded.folderListComplete, true);
});
