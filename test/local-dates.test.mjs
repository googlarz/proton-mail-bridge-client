import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchCompiler } from "../node_modules/imapflow/dist/esm/search-compiler.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { parseGrantExpiry } from "../dist/cli.js";
import { AnalyticsService } from "../dist/services/analytics-service.js";
import { AutoresponderService, skipReason } from "../dist/services/autoresponder-service.js";
import { LocalIndexService } from "../dist/services/local-index-service.js";
import { RulesService } from "../dist/services/rules-service.js";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { evaluateCommitments } from "../dist/tools/commitments.js";
import { localDay, parseWhen, startOfDay } from "../dist/utils/dates.js";
import { createEmailId, summarizeCalendarText } from "../dist/utils/helpers.js";
import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";
import { createMessage, makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";

// A time without a UTC offset, a date and "today" mean this computer's local time (a rule's time zone where it has
// one). Each test pins the process to a zone away from UTC, so it checks the same thing wherever the suite runs.
const ZONES = ["Pacific/Kiritimati", "America/Los_Angeles", "America/Havana", "Asia/Kolkata", "UTC"];
const RUNNER_ZONE = process.env.TZ;

function inZone(zone, name, fn) {
  test(`${name} [${zone}]`, async (t) => {
    process.env.TZ = zone;
    try {
      await fn(t);
    } finally {
      if (RUNNER_ZONE === undefined) delete process.env.TZ;
      else process.env.TZ = RUNNER_ZONE;
    }
  });
}

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "local-dates-"));
  try {
    await fn(dir);
  } finally {
    await closeTrackedIndexes();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const connection = { host: "127.0.0.1", port: 9, secure: false, username: "owner@example.com", password: "x" };
const config = (dataDir) => ({ dataDir, smtp: connection, imap: connection, debug: false, runtime: {} });

const mail = (uid, at, overrides = {}) => ({
  id: `INBOX::1::${uid}`, folder: "INBOX", uid, seq: uid, messageId: `<${uid}@x>`, subject: `m${uid}`, references: [],
  from: [{ address: "alice@example.com" }], to: [{ address: "owner@example.com" }], cc: [], bcc: [], replyTo: [],
  date: at, internalDate: at, flags: [], isRead: false, isStarred: false, hasAttachments: false, attachments: [], labels: [],
  isAutomated: false, securityLevel: "ok", preview: "", size: 1, ...overrides,
});

test("a value with an offset is that instant; one without is the wall clock of the zone, across clock changes", () => {
  const at = (value, zone) => parseWhen(value, zone)?.toISOString();
  assert.equal(at("2026-03-05T12:00:00+01:00", "Asia/Kolkata"), "2026-03-05T11:00:00.000Z");
  assert.equal(at("2026-03-05T12:00:00Z", "Asia/Kolkata"), "2026-03-05T12:00:00.000Z");
  assert.equal(at("2026-03-05", "Asia/Kolkata"), "2026-03-04T18:30:00.000Z");
  assert.equal(at("2026-03-05 09:00", "Asia/Kolkata"), "2026-03-05T03:30:00.000Z");
  // Warsaw skips 02:00-03:00 on 29 March (a skipped time moves forward) and repeats it on 25 October (the earlier one).
  assert.equal(at("2026-03-29T02:30", "Europe/Warsaw"), "2026-03-29T01:30:00.000Z");
  assert.equal(at("2026-10-25T02:30", "Europe/Warsaw"), "2026-10-25T00:30:00.000Z");
  // Cuba changes at midnight: one day starts at 01:00, another has two midnights.
  assert.equal(startOfDay("2026-03-08", "America/Havana").toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(startOfDay("2026-11-01", "America/Havana").toISOString(), "2026-11-01T04:00:00.000Z");
  for (const bad of ["2026-02-30", "2026-02-30T10:00:00Z", "2026-13-01", "2026-03-05T25:00", "soon", ""]) assert.equal(parseWhen(bad), undefined, bad);
});

inZone("America/Havana", "without a time zone argument the computer's own clock changes are honoured", () => {
  assert.equal(parseWhen("2026-03-08").toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(parseWhen("2026-11-01").toISOString(), "2026-11-01T04:00:00.000Z");
});

// ---- F5: IMAP date ranges -------------------------------------------------------------------

const MONTH = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const HOUR = 3_600_000;
// Every hour of ten days around 5 March, and the seconds next to the bounds the cases below use.
const STORE = [
  ...Array.from({ length: 240 }, (_, i) => Date.UTC(2026, 2, 1) + i * HOUR),
  ...[new Date(Date.UTC(2026, 2, 5, 12)).getTime(), Date.UTC(2026, 2, 6, 6)].flatMap((at) => [at - 1000, at + 1000]),
].map((at, index) => ({ uid: index + 1, at }));

// A mailbox that answers the command imapflow really compiles, comparing whole days in a zone of its own.
async function mailboxService(serverOffsetHours, capabilities = new Map()) {
  const service = new SimpleIMAPService({ ...config("/nonexistent-local-dates") });
  const commands = [];
  const client = {
    mailbox: { path: "INBOX", uidValidity: 1n, exists: STORE.length, flags: new Set(), permanentFlags: new Set() },
    async search(query) {
      const words = (await searchCompiler({ capabilities, enabled: new Set(), mailbox: this.mailbox }, query)).map((a) => String(a.value));
      commands.push(words.join(" "));
      const bound = (key) => {
        const index = words.indexOf(key);
        if (index < 0) return undefined;
        const [day, month, year] = words[index + 1].split("-");
        return Date.UTC(Number(year), MONTH[month], Number(day));
      };
      const serverDay = (at) => Math.floor((at + serverOffsetHours * HOUR) / (24 * HOUR)) * 24 * HOUR;
      const since = bound("SINCE");
      const before = bound("BEFORE");
      return STORE.filter((m) => (since === undefined || serverDay(m.at) >= since) && (before === undefined || serverDay(m.at) < before)).map((m) => m.uid);
    },
    async *fetch(uids) {
      for (const m of STORE) if (uids.includes(m.uid)) yield { uid: m.uid, internalDate: new Date(m.at), flags: new Set(), envelope: {} };
    },
  };
  service.withMailbox = async (_folder, _readOnly, action) => action(client);
  service.getMailboxUidValidity = async () => "1";
  service.resolveSearchFolders = async () => ["INBOX"];
  return { service, commands };
}

const between = (from, until) => STORE.filter((m) => m.at >= from && m.at < until).map((m) => m.uid);
const local = (...parts) => new Date(...parts).getTime();

for (const zone of ZONES) {
  inZone(zone, "a bulk action matches exactly the requested range, whatever day the server thinks it is", async () => {
    const cases = [
      [{ before: "2026-03-05" }, () => between(0, local(2026, 2, 6))],
      [{ since: "2026-03-05" }, () => between(local(2026, 2, 5), Infinity)],
      [{ since: "2026-03-05", before: "2026-03-05" }, () => between(local(2026, 2, 5), local(2026, 2, 6))],
      [{ before: "2026-03-05T12:00:00Z" }, () => between(0, Date.UTC(2026, 2, 5, 12) + 1)],
      [{ before: "2026-03-05T23:00:00-07:00" }, () => between(0, Date.UTC(2026, 2, 6, 6) + 1)],
      [{ since: "2026-03-05T00:00:00+14:00" }, () => between(Date.UTC(2026, 2, 4, 10), Infinity)],
      [{ since: "2026-03-05T06:00:00", before: "2026-03-05T18:00:00" }, () => between(local(2026, 2, 5, 6), local(2026, 2, 5, 18) + 1)],
    ];
    for (const offset of [-12, 0, 14]) {
      const { service } = await mailboxService(offset);
      for (const [match, expected] of cases) {
        assert.deepEqual(await service.resolveUidsForBulkOp("INBOX", undefined, match), expected(), `${JSON.stringify(match)}, server UTC${offset}`);
      }
    }
  });
}

inZone("America/Los_Angeles", "imapflow sends the days asked for, without adding one, and search and count agree with bulk", async () => {
  const { service, commands } = await mailboxService(0);
  const expected = between(0, Date.UTC(2026, 2, 5, 12) + 1);
  assert.deepEqual(await service.resolveUidsForBulkOp("INBOX", undefined, { since: "2026-03-05T00:00:00Z", before: "2026-03-05T12:00:00Z" }), between(Date.UTC(2026, 2, 5), Date.UTC(2026, 2, 5, 12) + 1));
  assert.match(commands[0], /SINCE 04-Mar-2026/i);
  assert.match(commands[0], /BEFORE 07-Mar-2026/i);
  assert.equal((await service.countMessages({ folder: "INBOX", dateTo: "2026-03-05T12:00:00Z" })).count, expected.length);
  const found = await service.searchEmails({ folder: "INBOX", dateTo: "2026-03-05T12:00:00Z", limit: 250 });
  assert.deepEqual(found.emails.map((email) => email.uid).sort((a, b) => a - b), expected);
});

// ---- F6 and F9: the local index -------------------------------------------------------------

const snapshot = (emails) => ({ emails, folders: [], syncedAt: new Date().toISOString(), folderStats: [{ folder: "INBOX", strategy: "recent", lastSyncAt: new Date().toISOString() }] });

for (const zone of ["Pacific/Kiritimati", "America/Los_Angeles"]) {
  inZone(zone, "local index date filters are local days with inclusive bounds", () =>
    withDir(async (dir) => {
      const index = new LocalIndexService(config(dir));
      const at = (day, hour) => new Date(2026, 2, day, hour).toISOString();
      await index.recordSnapshot(snapshot([mail(1, at(4, 23)), mail(2, at(5, 0)), mail(3, at(5, 23)), mail(4, at(6, 1))]));
      const uids = async (query) => (await index.search({ folder: "INBOX", limit: 10, ...query })).emails.map((e) => e.uid).sort();
      assert.deepEqual(await uids({ dateFrom: "2026-03-05", dateTo: "2026-03-05" }), [2, 3]);
      assert.deepEqual(await uids({ dateTo: "2026-03-05T00:00:00" }), [1, 2]);
      assert.deepEqual(await uids({ dateFrom: at(5, 23) }), [3, 4]);
    }),
  );

  inZone(zone, "volume trends count a message on its local day", () =>
    withDir(async (dir) => {
      const when = [1, 23].map((hour) => {
        const t = new Date();
        t.setDate(t.getDate() - 2);
        t.setHours(hour, 0, 0, 0);
        return t;
      });
      const emails = when.map((t, i) => mail(i + 1, t.toISOString()));
      const expected = [[localDay(when[0]), 2]];
      const days = (points) => points.filter((p) => p.count).map((p) => [p.date, p.count]);
      const index = new LocalIndexService(config(dir));
      await index.recordSnapshot(snapshot(emails));
      assert.deepEqual(days(await index.getDailyVolume(7)), expected);
      assert.deepEqual(days(new AnalyticsService().getVolumeTrends(emails, 7)), expected);
      assert.equal((await index.getDailyVolume(7)).at(-1).date, localDay(new Date()));
    }),
  );
}

// ---- F1: autoresponder window ---------------------------------------------------------------

inZone("America/Los_Angeles", "autoresponder bounds without an offset are read in the rule's time zone, and follow it", () =>
  withDir(async (dir) => {
    const service = new AutoresponderService(config(dir));
    const first = await service.set({ enabled: true, body: "x", timezone: "Europe/Warsaw", startsAt: "2026-12-24T18:00", endsAt: "2027-01-04" });
    assert.deepEqual([first.startsAt, first.endsAt], ["2026-12-24T17:00:00.000Z", "2027-01-03T23:00:00.000Z"]);
    const moved = await service.set({ timezone: "America/New_York" });
    assert.deepEqual([moved.startsAt, moved.endsAt], ["2026-12-24T23:00:00.000Z", "2027-01-04T05:00:00.000Z"]);
    const fixed = await service.set({ startsAt: "2026-12-24T18:00:00+01:00" });
    assert.equal((await service.set({ timezone: "Asia/Kolkata" })).startsAt, fixed.startsAt, "an explicit offset does not move");
    await assert.rejects(service.set({ startsAt: "2026-02-30T10:00" }), /startsAt must be a date/);
  }),
);

// ---- F8: daily caps -------------------------------------------------------------------------

const capped = (daily, timezone) => ({ rule: { enabled: true, replyEveryDays: 1, dailyLimit: 1, timezone }, replies: {}, handled: [], daily, sentTotal: 0, version: 2 });
const verdict = (state, now) => skipReason(mail(5, new Date(now).toISOString()), state, ["owner@example.com"], now);

inZone("America/Los_Angeles", "the autoresponder's daily cap resets at midnight in the rule's zone", () =>
  withDir(async (dir) => {
    const service = new AutoresponderService(config(dir));
    await service.set({ enabled: true, body: "x", timezone: "Asia/Tokyo", dailyLimit: 1 }, Date.parse("2026-11-01T00:00:00Z"));
    // 08:00 and 23:00 on 30 November in Tokyo are two different UTC days.
    const first = Date.parse("2026-11-29T23:00:00Z");
    const later = Date.parse("2026-11-30T14:00:00Z");
    const sent = [];
    const send = async (reply) => { sent.push(reply); };
    await service.process([mail(1, new Date(first).toISOString())], ["owner@example.com"], send, first);
    const second = await service.process([mail(2, new Date(later).toISOString(), { from: [{ address: "bob@example.com" }] })], ["owner@example.com"], send, later);
    assert.equal(sent.length, 1);
    assert.deepEqual(second.skipped.map((s) => s.reason), ["daily-limit"]);
    const nextDay = Date.parse("2026-11-30T15:00:00Z");
    await service.process([mail(3, new Date(nextDay).toISOString(), { from: [{ address: "cy@example.com" }] })], ["owner@example.com"], send, nextDay);
    assert.equal(sent.length, 2);
  }),
);

inZone("Pacific/Kiritimati", "a daily count stored by an older version (a UTC day) stays in force", () => {
  const now = Date.parse("2026-11-30T12:00:00Z"); // 1 December, 02:00 local
  for (const date of ["2026-11-30", "2026-12-01"]) assert.equal(verdict(capped({ date, count: 1 }), now), "daily-limit", date);
  assert.notEqual(verdict(capped({ date: "2026-11-29", count: 1 }), now), "daily-limit");
  assert.notEqual(verdict(capped({ date: "2026-11-30", count: 1, at: "2026-11-30T09:00:00Z" }), now), "daily-limit", "counted before local midnight");
});

inZone("America/Los_Angeles", "the forwarding cap resets at local midnight", () =>
  withDir(async (dir) => {
    const rules = new RulesService(config(dir));
    assert.equal(await rules.reserveForwards(1000, local(2026, 10, 30, 10)), 50);
    assert.equal(await rules.reserveForwards(1, local(2026, 10, 30, 23)), 0, "the same local day, another UTC day");
    assert.equal(await rules.forwardsToday(local(2026, 10, 30, 23)), 50);
    assert.equal(await rules.claimForward("r", "<m@x>", local(2026, 10, 30, 23, 30)), "limit");
    assert.equal(await rules.forwardsToday(local(2026, 11, 1, 0, 5)), 0);
    assert.equal(await rules.claimForward("r", "<m@x>", local(2026, 11, 1, 0, 5)), "claimed");
  }),
);

// ---- F2 and F3: commitments -----------------------------------------------------------------

for (const [zone, hour] of [["Pacific/Kiritimati", 8], ["America/Los_Angeles", 20]]) {
  inZone(zone, "commitments are due and overdue by the local date", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: local(2026, 10, 30, hour) });
    const items = ["2026-11-29", "2026-11-30", "2026-12-01"].map((due) => ({ id: due, status: "open", direction: "mine", text: "x", due }));
    const out = await evaluateCommitments({ commitmentService: { list: async () => items } }, [], "open", (id) => id);
    assert.deepEqual(out.map((item) => item.state), ["overdue", "due-today", "open"]);
    assert.equal(out[0].daysOverdue, 1);
  });
}

const certificate = makeCertificate();

test("'tomorrow' in a mail counts from the day the mail was written", certificate ? {} : { skip: "openssl is not available to make a test certificate" }, () =>
  withDir(async (dir) => {
    const written = new Date(Date.now() - 6 * 86_400_000);
    const bridge = await startFakeBridge({
      mode: "starttls", certificate,
      folders: { Sent: { uidValidity: 2, specialUse: "\\Sent", messages: [createMessage(1, { subject: "Offer", from: "owner@example.com", to: "pat@client.example", flags: ["\\Seen"], date: written, body: "I'll send the offer tomorrow.\r\n" })] } },
    });
    const conn = { imap: { ...connection, port: bridge.port, password: "secret" }, smtp: connection };
    const base = {
      ...conn, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
      accounts: [{ address: "owner@example.com", slug: "owner-example-com", ...conn, dataDir: dir }],
      runtime: { readOnly: true, allowSend: false, allowRemoteDraftSync: false, allowedActions: [], startupSync: false, autoSyncFolder: "Sent", autoSyncFull: false, autoSyncLimitPerFolder: 100, idleWatchEnabled: false, allowEmptyInbox: false },
    };
    const { server } = createServer(base, { startBackgroundSync: false });
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(b), client.connect(a)]);
      const result = await client.callTool({ name: "find_commitments", arguments: { direction: "mine" } });
      const found = JSON.parse(result.content.find((c) => c.type === "text").text);
      const next = new Date(written);
      next.setDate(next.getDate() + 1);
      assert.deepEqual(found.candidates?.map((c) => c.due), [localDay(next)], JSON.stringify(found));
    } finally {
      await client.close();
      await server.close();
      await bridge.close();
    }
  }),
);

// ---- F4: calendar summaries -----------------------------------------------------------------

test("a calendar summary keeps the time zone and shows the last day of an all-day event", () => {
  const event = (...lines) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "SUMMARY:Call", ...lines, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  assert.equal(
    summarizeCalendarText(event("DTSTART;TZID=America/New_York:20261215T090000", 'DTEND;TZID="America/New_York":20261215T100000')),
    "Call | Starts 20261215T090000 (America/New_York) | Ends 20261215T100000 (America/New_York)",
  );
  assert.equal(summarizeCalendarText(event("DTSTART;VALUE=DATE:20261215", "DTEND;VALUE=DATE:20261216")), "Call | Starts 20261215 | Ends 20261215");
  assert.equal(summarizeCalendarText(event("DTSTART;VALUE=DATE:20261231", "DTEND;VALUE=DATE:20270103")), "Call | Starts 20261231 | Ends 20270102");
  assert.equal(summarizeCalendarText(event("DTSTART;VALUE=DATE:20261215", "DTEND;VALUE=DATE:20261215")), "Call | Starts 20261215 | Ends 20261215");
});

// ---- F7 and F10: times given to tools and the CLI -------------------------------------------

inZone("America/Los_Angeles", "snooze, reminder and scheduled send read a time without an offset the same way", () =>
  withDir(async (dir) => {
    const runtime = { readOnly: false, allowSend: true, allowRemoteDraftSync: false, allowedActions: ["archive", "mark_read", "move", "trash"], startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false, autoSyncLimitPerFolder: 100, idleWatchEnabled: false, allowEmptyInbox: false };
    const { server, accountManager } = createServer(
      { ...config(dir), cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5, runtime, accounts: [{ address: "owner@example.com", slug: "owner-example-com", imap: connection, smtp: connection, dataDir: dir }] },
      { startBackgroundSync: false },
    );
    const bundle = accountManager.primary();
    const seen = {};
    bundle.snoozeService.snooze = async (_id, wakeAt) => { seen.snooze = wakeAt; return { id: "s1", currentEmailId: "x", wakeAt }; };
    bundle.imapService.getEmailById = async () => ({ messageId: "<m@x>", subject: "s", to: [] });
    bundle.replyReminderService.set = async (input) => { seen.remind = input.remindAt.toISOString(); return { id: "r1", emailId: input.emailId, messageId: input.messageId, subject: "s", to: [], remindAt: seen.remind, createdAt: seen.remind }; };
    bundle.deliveryQueueService.enqueue = async (_payload, sendAt) => { seen.send = sendAt; return { id: "q1", sendAt, status: "pending" }; };
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(b), client.connect(a)]);
      const call = async (name, args) => {
        const result = await client.callTool({ name, arguments: args });
        assert.ok(!result.isError, JSON.stringify(result.content));
        return JSON.parse(result.content.find((c) => c.type === "text").text);
      };
      const year = new Date().getFullYear() + 1;
      const expected = new Date(year, 2, 5).toISOString();
      const emailId = createEmailId("INBOX", 5, "100");
      await call("snooze_email", { emailId, wakeAt: `${year}-03-05` });
      await call("set_reply_reminder", { emailId, remindAt: `${year}-03-05` });
      const draft = await call("create_draft", { to: ["pat@example.com"], subject: "s", body: "b" });
      await call("schedule_draft", { draftId: draft.id ?? draft.draft.id, sendAt: `${year}-03-05` });
      assert.deepEqual(seen, { snooze: expected, remind: expected, send: expected });
    } finally {
      await client.close();
      await server.close();
    }
  }),
);

for (const zone of ["Pacific/Kiritimati", "America/Los_Angeles"]) {
  inZone(zone, "a grant expiry without an offset is local, a bare date being the start of that day", () => {
    assert.equal(parseGrantExpiry("2026-12-01").getTime(), local(2026, 11, 1));
    assert.equal(parseGrantExpiry("2026-12-01T18:00").getTime(), local(2026, 11, 1, 18));
    assert.equal(parseGrantExpiry("2026-12-01T18:00:00Z").toISOString(), "2026-12-01T18:00:00.000Z");
    assert.throws(() => parseGrantExpiry("2026-02-30"), /--expires/);
  });
}
