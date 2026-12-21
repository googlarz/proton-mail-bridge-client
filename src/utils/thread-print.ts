// Which messages a printed conversation holds. The index groups loosely (by headers anyone can write, or by subject)
// and folds every copy of a Message-ID into one message, so for paper each copy is read: copies that differ are all
// printed, junk folders are left out, and everything left out is counted and said.

import { createHash } from "node:crypto";
import { extractMessageIdList, mimeHeaderString, normalizeMailboxLabel, normalizeMessageId } from "./helpers.js";
import type { PrintableMessage } from "./mail-print.js";
import { isTrashPath } from "./mail-security.js";

export type ExcludedFolderKind = "Spam" | "Trash" | "Drafts";

export interface ThreadCopy {
  emailId: string;
  folder: string;
  excluded?: ExcludedFolderKind;
  /** All Mail, Starred or a label: another view of a copy that lives in a folder. */
  virtual: boolean;
}

/** One message of the index's conversation: every copy it has under one Message-ID. */
export interface ThreadCandidate {
  messageId?: string;
  copies: ThreadCopy[];
}

export interface LoadedMessage extends PrintableMessage {
  /** Read through All Mail, Starred or a label, which says nothing about the folder it is in. */
  virtual?: boolean;
}

/** Copies of a message with this Message-ID in real folders, whether or not the index has them. */
export type LocateCopies = (messageId: string) => AsyncIterable<ThreadCopy>;

export const THREAD_PRINT_LIMITS = { messages: 50, bytes: 25 * 1024 * 1024, reads: 200 };

export function excludedFolderKind(folder: string, specialUse?: string): ExcludedFolderKind | undefined {
  if (specialUse === "\\Junk") return "Spam";
  if (specialUse === "\\Trash") return "Trash";
  if (specialUse === "\\Drafts") return "Drafts";
  // A label may be called "Trash" or "Spam"; it is not that folder.
  if (folder.startsWith("Labels/")) return undefined;
  if (isTrashPath(folder)) return "Trash";
  const name = normalizeMailboxLabel(folder.replace(/^inbox\./i, ""));
  return name === "Spam" || name === "Trash" || name === "Drafts" ? name : undefined;
}

// Equal when the printed page would be equal.
function fingerprint({ parsed }: LoadedMessage): string {
  const addresses = [parsed.from, parsed.to, parsed.cc].map((value) => [value].flat().map((entry) => entry?.text ?? ""));
  const attachments = (parsed.attachments ?? []).map((attachment) => [mimeHeaderString(attachment.filename), attachment.size, attachment.checksum]);
  return createHash("sha256")
    .update(JSON.stringify([normalizeMessageId(parsed.messageId), addresses, parsed.date, parsed.subject, parsed.html || parsed.text, attachments]))
    .digest("hex");
}

// What of a message gets printed: its text, with an embedded image repeated at every reference. Attachments are not.
const weight = ({ parsed }: LoadedMessage): number => Buffer.byteLength(parsed.html || parsed.text || "");

const headerIds = ({ parsed }: PrintableMessage): string[] => [
  ...extractMessageIdList(parsed.messageId),
  ...extractMessageIdList(parsed.inReplyTo),
  ...extractMessageIdList(parsed.references),
];

// Remarks on messages that share a Message-ID, and on those no reply header connects to the requested one.
function annotate(messages: PrintableMessage[], requested: PrintableMessage): void {
  const connected = new Set([requested]);
  const ids = new Set(headerIds(requested));
  for (let grew = true; grew; ) {
    grew = false;
    for (const message of messages) {
      if (connected.has(message) || !headerIds(message).some((id) => ids.has(id))) continue;
      connected.add(message);
      for (const id of headerIds(message)) ids.add(id);
      grew = true;
    }
  }
  for (const message of messages) {
    const messageId = normalizeMessageId(message.parsed.messageId);
    message.notes = [
      ...(messageId && messages.some((other) => other !== message && normalizeMessageId(other.parsed.messageId) === messageId)
        ? ["Another copy with the same Message-ID but different content is also printed here. At most one of them can be what was really sent under it."]
        : []),
      ...(connected.has(message)
        ? []
        : ["No In-Reply-To or References header connects this to the message you exported; it was grouped with it by subject or by the index."]),
    ];
  }
}

const folderOf = (counts: Map<ExcludedFolderKind, number>): string => [...counts].map(([kind, count]) => `${count} in ${kind}`).join(", ");

const UNVERIFIED =
  "Folder not verified: this was seen only through All Mail or a label, so it may be a draft, spam or a deleted message.";

/**
 * `candidates` are the conversation's messages, oldest first. The requested copy is always printed; the others are
 * read newest first until a limit is reached, and are returned oldest first.
 */
export async function assemblePrintableThread(
  requestedId: string,
  requested: LoadedMessage,
  candidates: ThreadCandidate[],
  read: (emailId: string) => Promise<LoadedMessage>,
  { locate, limits = THREAD_PRINT_LIMITS }: { locate?: LocateCopies; limits?: typeof THREAD_PRINT_LIMITS } = {},
): Promise<{ messages: PrintableMessage[]; notices: string[] }> {
  let bytes = weight(requested);
  if (bytes > limits.bytes) throw new Error("The requested message exceeds the thread print size limit.");
  let own = candidates.findIndex((candidate) => candidate.copies.some((copy) => copy.emailId === requestedId));
  const requestedMessageId = normalizeMessageId(requested.parsed.messageId);
  if (own === -1 && requestedMessageId) own = candidates.findIndex((candidate) => candidate.messageId === requestedMessageId);

  // `home`: seen in a real folder, so its folder labels can be trusted.
  const first = { position: own === -1 ? candidates.length : own, key: fingerprint(requested), message: requested, folders: new Set(requested.folders), home: !requested.virtual };
  const printed = [first];
  const dropped = new Set<string>();
  const leftOut = new Map<ExcludedFolderKind, number>();
  let failed = 0;
  let overLimit = 0;
  let reads = 1; // The requested copy was loaded by the caller.
  let full = false;

  // Where a copy seen only through a view really lives: the copy with the same content in a real folder.
  const homeOf = async (message: LoadedMessage, key: string): Promise<ThreadCopy | undefined> => {
    if (!locate || !message.parsed.messageId || reads >= limits.reads) return undefined;
    for await (const copy of locate(message.parsed.messageId)) {
      if (reads >= limits.reads) break;
      reads++;
      try {
        if (fingerprint(await read(copy.emailId)) === key) return copy;
      } catch {
        // gone since the search
      }
    }
    return undefined;
  };

  // The requested one is printed wherever it lives, Trash included. Looked up early, so the time budget reaches it.
  const placeRequested = async (): Promise<void> => {
    if (first.home) return;
    const home = await homeOf(requested, first.key);
    if (!home) return;
    first.folders = new Set([home.folder, ...first.folders]);
    first.home = true;
  };
  if (own === -1) await placeRequested();

  const newestFirst = candidates.map((_, index) => index).reverse();
  for (const position of own === -1 ? newestFirst : [own, ...newestFirst.filter((index) => index !== own)]) {
    const others = candidates[position].copies.filter((copy) => copy.emailId !== requestedId);
    const excluded = new Set<ExcludedFolderKind>();
    // The requested message's Spam, Trash and Drafts copies are read too: one with the same content is where it is.
    if (position !== own) for (const copy of others) if (copy.excluded) excluded.add(copy.excluded);
    // A Message-ID alone cannot tell whether the virtual view is the excluded copy.
    const compareExcluded = position === own || others.some((copy) => copy.virtual);
    const wanted = others
      .filter((copy) => compareExcluded || !copy.excluded)
      .sort((left, right) => Number(left.virtual) - Number(right.virtual));
    for (const copy of wanted) {
      full ||= reads >= limits.reads;
      if (full) {
        overLimit += 1;
        break;
      }
      reads += 1;
      let message: LoadedMessage;
      try {
        message = await read(copy.emailId);
      } catch {
        failed += 1;
        continue;
      }
      const key = fingerprint(message);
      const same = printed.find((entry) => entry.key === key);
      if (same) {
        same.folders.add(copy.folder);
        same.home ||= !copy.virtual;
      } else if (copy.excluded) {
        excluded.add(copy.excluded);
        dropped.add(key);
      } else if (copy.virtual && dropped.has(key)) {
        // Another view of a copy already found in an excluded folder.
      } else if (printed.length >= limits.messages || bytes + weight(message) > limits.bytes) {
        full = true;
        overLimit += 1;
        break;
      } else {
        const home = copy.virtual ? await homeOf(message, key) : undefined;
        if (home?.excluded) {
          excluded.add(home.excluded);
          dropped.add(key);
          continue;
        }
        bytes += weight(message);
        printed.push({ position, key, message, folders: new Set([...(home ? [home.folder] : []), copy.folder]), home: !copy.virtual || Boolean(home) });
      }
    }
    for (const kind of excluded) leftOut.set(kind, (leftOut.get(kind) ?? 0) + 1);
    if (position === own) await placeRequested();
  }
  const entries = printed.sort((left, right) => left.position - right.position);
  const messages = entries.map((entry): PrintableMessage => Object.assign(entry.message, { folders: [...entry.folders] }));
  annotate(messages, requested);
  const unverified = entries.filter((entry) => !entry.home);
  for (const entry of unverified) entry.message.notes?.push(UNVERIFIED);
  const notices = [
    ...(leftOut.size ? [`Not included, because a conversation export leaves these folders out: ${folderOf(leftOut)}.`] : []),
    ...(unverified.length
      ? [`Folder not verified for ${unverified.length} message(s), marked below: a draft, spam or a deleted message may be among them.`]
      : []),
    ...(failed ? [`Not included, because they could not be loaded (moved or deleted since the last sync, or the connection failed): ${failed}.`] : []),
    ...(overLimit
      ? [`Cut short: ${overLimit} more message(s) of this conversation were not printed. The limits are ${limits.messages} messages, ${Math.round(limits.bytes / (1024 * 1024))} MB of printed text and images, and ${limits.reads} copies read; the newest were kept.`]
      : []),
  ];
  return { messages, notices };
}
