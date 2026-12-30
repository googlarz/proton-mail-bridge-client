import test from "node:test";
import assert from "node:assert/strict";
import { handleReadingTool } from "../dist/tools/reading.js";
import { TOOLS } from "../dist/tools/definitions.js";

const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();

// Pages like SimpleIMAPService.getEmails: by UID, in the asked direction.
function account(slug, dates, calls = []) {
  const all = dates.map((date, i) => ({ id: `INBOX::1::${i + 1}`, uid: i + 1, internalDate: day(date), folder: "INBOX", from: [], subject: "s", attachments: [] }));
  return {
    account: { slug, address: `${slug}@example.com` },
    config: { runtime: {} },
    imapService: {
      async getEmails({ offset = 0, limit, sortByUid }) {
        calls.push({ slug, offset, limit });
        const sorted = sortByUid === "asc" ? all : [...all].reverse();
        return { folder: "INBOX", total: all.length, limit, offset, emails: sorted.slice(offset, offset + limit) };
      },
    },
    localIndexService: {
      search: async (input) => { calls.push({ slug, threadId: input.threadId }); return { total: 0, emails: [], lastSyncAt: undefined }; },
      getFreshness: async () => ({ storedMessageCount: 1, isStale: false }),
      getSyncCheckpointMap: async () => ({}),
    },
  };
}

function context(bundles) {
  const manager = {
    all: () => bundles,
    primary: () => bundles[0],
    additionalSlugs: () => bundles.slice(1).map((bundle) => bundle.account.slug),
    bySlugOrPrimary: (slug) => bundles.find((bundle) => bundle.account.slug === slug) ?? bundles[0],
  };
  return {
    accountManager: manager,
    resolveAccountArg: (args) => bundles.find((bundle) => bundle.account.slug === args.account),
    imapService: bundles[0].imapService,
    localIndexService: bundles[0].localIndexService,
    embeddingsFor: () => undefined,
    config: { runtime: {} },
  };
}

const uids = (result) => result.structuredContent.emails.map((email) => Number(email.id.split("::").at(-1)));

test("get_emails of one named account pages in the server, oldest first too", async () => {
  const calls = [];
  const ctx = context([account("main", [1]), account("work", [1, 2, 3, 4], calls)]);
  for (let offset = 0; offset < 4; offset += 1) {
    const result = await handleReadingTool("get_emails", { account: "work", sortByUid: "asc", limit: 1, offset }, ctx);
    assert.deepEqual(uids(result), [offset + 1]);
    assert.ok(result.structuredContent.emails[0].id.startsWith("work::"));
  }
  assert.deepEqual(calls.map((call) => call.limit), [1, 1, 1, 1]);
});

test("merged get_emails pages neither repeat nor skip when dates disagree with UIDs", async () => {
  const ctx = context([account("main", [1, 9, 3]), account("work", [2, 4, 5])]);
  for (const sortByUid of ["asc", "desc"]) {
    const seen = [];
    for (let offset = 0; offset < 6; offset += 1) {
      const result = await handleReadingTool("get_emails", { sortByUid, limit: 1, offset }, ctx);
      seen.push(result.structuredContent.emails[0].id);
    }
    assert.equal(new Set(seen).size, 6, `${sortByUid}: ${seen}`);
  }
  await assert.rejects(handleReadingTool("get_emails", { offset: 20_000 }, ctx), /Pass account/);
});

test("search_indexed_emails takes a secondary account's thread id as get_threads returns it", async () => {
  const calls = [];
  const ctx = context([account("main", [], calls), account("work", [], calls)]);
  await handleReadingTool("search_indexed_emails", { threadId: "work::thread-1" }, ctx);
  assert.deepEqual(calls.filter((call) => "threadId" in call), [{ slug: "work", threadId: "thread-1" }]);
});

test("search_indexed_emails does not promise to stay off IMAP", () => {
  const { description } = TOOLS.find((tool) => tool.name === "search_indexed_emails");
  assert.doesNotMatch(description, /without making any IMAP connection/);
  assert.match(description, /refreshes the index/);
});
