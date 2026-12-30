import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UndoJournalService } from "../dist/services/undo-journal-service.js";
import { undoJournal } from "../dist/tools/undo.js";

const item = (n) => ({ emailId: `INBOX::1::${n}`, folder: "INBOX", ok: true, labelsAdded: ["Labels/x"] });
const later = (minutes) => new Date(Date.now() + minutes * 60_000);

async function withService(fn) {
  const dir = await mkdtemp(join(tmpdir(), "undo-claim-"));
  try {
    const service = new UndoJournalService({ dataDir: dir });
    const { id } = await service.begin("bulk_move", [item(1), item(2)]);
    await service.complete(id, [item(1), item(2)]);
    await fn(service, id);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("a running undo keeps its claim, and one that lost it cannot write the outcome", async () => {
  await withService(async (service, id) => {
    const first = await service.beginUndo(id);
    await service.saveUndoProgress?.(id, first.undoToken, undefined, later(4));
    await assert.rejects(service.beginUndo(id, later(8)), /being undone right now/);
    const second = await service.beginUndo(id, later(10));
    await assert.rejects(service.finishUndo(id, [], first.undoToken), /taken over/);
    await service.finishUndo(id, second.items, second.undoToken);
  });
});

test("each undone message is written down before the next one starts", async () => {
  await withService(async (service, id) => {
    const seen = [];
    const bundle = {
      undoJournalService: service,
      config: { runtime: { readOnly: false, allowedActions: ["move"] } },
      imapService: {
        updateMessageLabels: async () => {
          seen.push((await service.get(id)).items.map((entry) => Boolean(entry.undone)));
          return { notFound: [] };
        },
      },
    };
    await undoJournal(bundle, id, false);
    assert.deepEqual(seen, [[false, false], [true, false]]);
  });
});
