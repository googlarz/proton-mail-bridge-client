import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { EmailSummary } from "../types/index.js";
import { writeFileAtomic } from "./atomic-write.js";
import { isFileNotFound, setAsideCorruptStore } from "./corrupt-store.js";
import { withFileLock } from "./file-lock.js";
import { logger } from "./logger.js";
import { readRegularFile } from "./regular-file.js";

// Mail put into a folder by import_email did not arrive from anyone: its From, date and headers are whatever the file
// says. It is recorded here (on disk, as another process may run the sync) and kept from everything that acts on new
// mail by itself.
const MAX_ENTRIES = 20_000;

const storePath = (dataDir: string): string => join(dataDir, "imported-mail.json");

const idKey = (messageId: string): string => `id:${messageId.trim().replace(/^<|>$/g, "")}`;
const second = (date: string | Date | undefined): number => Math.floor(new Date(date ?? 0).getTime() / 1000);
// A summary read from the mailbox says "(no subject)" where the message has none.
const subjectKey = (subject: string | undefined): string => {
  const text = (subject ?? "").trim();
  return text === "(no subject)" ? "" : text.slice(0, 200);
};
/** For a message without a Message-ID: the second it is dated and its subject. */
const dateKey = (date: string | Date | undefined, subject: string | undefined): string => `at:${second(date)}:${subjectKey(subject)}`;
/** The same from what the message itself says (Date header, sender, subject), should the server not keep the internal date. */
const headerKey = (date: string | Date, from: string | undefined, subject: string | undefined): string =>
  `sent:${second(date)}:${(from ?? "").trim().toLowerCase()}:${subjectKey(subject)}`;

async function load(dataDir: string): Promise<string[]> {
  const path = storePath(dataDir);
  try {
    const parsed = JSON.parse(await readRegularFile(path)) as { keys?: unknown };
    return Array.isArray(parsed.keys) ? parsed.keys.filter((key): key is string => typeof key === "string") : [];
  } catch (error) {
    if (!isFileNotFound(error)) setAsideCorruptStore(path, error, logger, "ImportedMail");
    return [];
  }
}

/** Called before the message is appended, so a sync that runs at once already knows it. */
export async function recordImported(dataDir: string, message: { messageId?: string; internalDate: Date; subject?: string; sentAt?: Date; from?: string }): Promise<void> {
  const added = message.messageId
    ? [idKey(message.messageId)]
    : [dateKey(message.internalDate, message.subject), ...(message.sentAt ? [headerKey(message.sentAt, message.from, message.subject)] : [])];
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await withFileLock(storePath(dataDir), async () => {
    const keys = (await load(dataDir)).filter((entry) => !added.includes(entry));
    keys.push(...added);
    await writeFileAtomic(storePath(dataDir), JSON.stringify({ keys: keys.slice(-MAX_ENTRIES) }));
  });
}

export async function withoutImported(dataDir: string, emails: EmailSummary[]): Promise<EmailSummary[]> {
  if (emails.length === 0) return emails;
  const keys = new Set(await load(dataDir));
  if (keys.size === 0) return emails;
  return emails.filter((email) => !(email.messageId && keys.has(idKey(email.messageId)))
    && !keys.has(dateKey(email.internalDate, email.subject))
    && !(email.date && keys.has(headerKey(email.date, email.from?.[0]?.address, email.subject))));
}
