// Real human approval. `confirmed: true` is an argument, so the model can set it itself (a persuaded model, a message that
// says "pass confirmed"). With PROTONMAIL_APPROVAL=elicit|require the SERVER asks the person through the client (MCP
// elicitation) and only their answer counts. The question is built here from what the server knows or will act on (the
// account, the tool, the recipients the mail will really go to - a reply's found the way the reply tool finds them, Reply-To
// included - a stored draft, a plan, the call's own arguments), never from text the model wrote about the action, and every
// piece of mail text in it is stripped of control and bidi characters and cut short. What is stored (a draft, a plan) is
// bound to the answer: the handler refuses to act if it is no longer what the person was shown.

import { safetyEnv } from "./env.js";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { FORWARD_DAILY_LIMIT, MAX_FORWARD_RECIPIENTS, type EffectiveRule } from "../services/rules-service.js";
import { contactPreviewDigest, importPreviewDigest, type ContactImportOutcome, type ContactPreview, type ImportRow, type PersonView } from "../services/contact-service.js";
import { CONTACT_NAME_MAX, CONTACT_NOTES_MAX } from "./vcard.js";
import type { AutoresponderRule } from "../services/autoresponder-service.js";
import { cleanContactText, wellFormed } from "./contact-text.js";
import { normalizeBoolean, parseEmails } from "./helpers.js";
import { FLAG_TOOLS, addsDeletedFlag, isGatedAction, isTaintGatedAction } from "./mail-security.js";
import type { SearchEmailsInput } from "../types/index.js";

export type ApprovalMode = "off" | "elicit" | "require";

export const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 120;

export function parseApprovalEnv(name: string): ApprovalMode {
  const raw = safetyEnv(name)?.toLowerCase();
  // An unfilled "${user_config.approval}" from a host that did not substitute it is "not set", not a typo to fail on.
  if (!raw) return "off";
  if (raw === "off" || raw === "elicit" || raw === "require") return raw;
  throw new Error(`${name} must be one of: off, elicit, require (got "${raw}").`);
}

// confirmed-gated tools that the taint gate does not list.
const ALSO_APPROVED = new Set(["approve_plan", "send_test_email", "delete_draft", "delete_template", "delete_label"]);

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : typeof value === "string" && value ? [value] : []);

/**
 * Whether this call is one a person must approve: what the confirmation gate asks `confirmed` for, plus approve_plan, and
 * after a high-risk message was read (`tainted`) every change, since the model's own `confirmed` counts for nothing here.
 */
export function needsApproval(name: string, args: Record<string, unknown>, declared: ReadonlySet<string>, tainted = false): boolean {
  if (tainted && isTaintGatedAction(name, args, declared)) return true;
  if (ALSO_APPROVED.has(name)) return true;
  // What a contact is called decides whom a nickname or a name leads to (resolve_recipient), so these are asked about every
  // time approval is on, whatever the taint gate says: an import, and a set_contact that sets aliases, a name or a merge.
  if (name === "import_contacts") return true;
  if (name === "set_contact" && (args.aliases !== undefined || args.displayName !== undefined || (typeof args.mergeWith === "string" && args.mergeWith.trim() !== ""))) return true;
  if (FLAG_TOOLS.has(name)) return addsDeletedFlag(strings(args.flagsToAdd));
  if (!isGatedAction(name, args, declared)) return false;
  return true;
}

/** Mail text on one line, without control, format (bidi, zero-width) or line-separator characters, cut to `max` characters. */
export function cleanForPrompt(value: unknown, max = 120): string {
  const text = wellFormed(String(value ?? "")).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

const quoted = (value: unknown, max?: number) => JSON.stringify(cleanForPrompt(value, max));
// Addresses as the handlers read them: a text is a comma- or semicolon-separated list.
const addresses = (value: unknown) => strings(value).flatMap((entry) => parseEmails(entry));
const addressSet = (values: string[]) => [...new Set(values.map((value) => value.trim().toLowerCase()))].sort().join("\n");
const NAME_SOURCE = { imported: "imported from a vCard file", you: "set by you" } as const;
const CHANGED = " (what was given was changed before it is stored: cleaned or duplicates removed; shown as stored)";

/** A stored name with where it came from. Always the store's own result (the contact preview), never worked out here. */
function storedName(person: PersonView | undefined): string {
  return person?.name ? `${quoted(person.name, CONTACT_NAME_MAX)} (${NAME_SOURCE[person.nameSource ?? "you"]})` : "none";
}

function importRowText(row: ImportRow): string {
  const left = [
    row.nameLeftOut ? `name left out because it is an alias of another person: ${quoted(row.nameLeftOut, CONTACT_NAME_MAX)}` : "",
    row.addressesLeftOut.length ? `addresses not attached because they belong to another person: ${listed(row.addressesLeftOut, 3, ADDRESS_WIDTH)}` : "",
  ].filter(Boolean);
  return `${personText(row.person, "nothing is stored for this card", true)} - ${row.status}${left.length ? `; ${left.join("; ")}` : ""}`;
}

const SHOWN_ADDRESSES = 5;
const NOTES_SHOWN = 500;
// Room kept for the remark that says the notes are shown cut.
const NOTES_REMARK_ROOM = 160;
/** The longest an address can be (RFC 5321), shown in full: an address cut short is not the address that will be used. */
const ADDRESS_WIDTH = 254;
const MAX_SHOWN_TAGS = 20;
const MAX_SHOWN_ALIASES = 10;
const ORG_WIDTH = 200;

/**
 * A person as the store would hold them after the call. In an effect line up to 10 aliases and 20 tags (what the store allows;
 * a hand-edited store can hold more) and up to 5 addresses in full are listed, the rest counted ("and N more"); in an import
 * row (`compact`) 3 of each. That bounds the line, so an effect line can never grow past the cap.
 */
function personText(person: PersonView | undefined, absent: string, compact = false): string {
  if (!person) return absent;
  const aliases = person.aliases.length ? listed(person.aliases, compact ? 3 : MAX_SHOWN_ALIASES) : "none";
  const tags = person.tags.length ? listed(person.tags, compact ? 3 : MAX_SHOWN_TAGS) : "none";
  const org = person.org ? `, org ${quoted(person.org, ORG_WIDTH)}` : "";
  return `name ${storedName(person)}, aliases ${aliases}, tags ${tags}${org}, addresses ${listed(person.addresses, compact ? 3 : SHOWN_ADDRESSES, ADDRESS_WIDTH)}`;
}

function listed(values: string[], max = 5, width = 80): string {
  const shown = values.slice(0, max).map((value) => quoted(value, width));
  return shown.join(", ") + (values.length > max ? ` and ${values.length - max} more` : "");
}

/** Everything of a stored draft that goes out when it is sent. */
export interface DigestableDraft {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  isHtml?: boolean;
  priority?: string;
  replyTo?: string;
  from?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: Array<{ filename: string; content: string; contentType?: string; cid?: string; contentDisposition?: string; sourcePath?: string }>;
}

export interface PlanItemForApproval {
  n: number;
  action: string;
  subject: string;
  emailId?: string;
  target?: string;
}

/** Who a reply or a forward really goes to, found the way the tool finds them; `from` and `replyTo` are the original message's. */
export interface SendTarget {
  to: string[];
  cc: string[];
  bcc: string[];
  from?: string[];
  replyTo?: string[];
}

export interface ApprovalLookups {
  account(args: Record<string, unknown>): string;
  /** The account a call that sends mail really sends through; `draftFrom` is the stored draft's own `from`. */
  sender?(name: string, args: Record<string, unknown>, draftFrom?: string): string;
  subject(id: string): Promise<string | undefined>;
  target(name: string, args: Record<string, unknown>): Promise<SendTarget | undefined>;
  /** What a set_contact call would store (names with their source, aliases, addresses, or why it is refused), from the contact service's own dry run. */
  contactPreview(args: Record<string, unknown>): Promise<ContactPreview | undefined>;
  /** What an import would store, card by card, from the contact service's own dry run, with the file's card count and a digest of its text. */
  vcard(path: string, args: Record<string, unknown>): Promise<{ refused: string } | { cards: number; digest: string; rows: ImportRow[]; total: number; outcome: ContactImportOutcome } | undefined>;
  draft(id: string): Promise<(DigestableDraft & { remoteDraft?: { emailId?: string } }) | undefined>;
  plan(planId: string, args: Record<string, unknown>): Promise<PlanItemForApproval[] | undefined>;
  /** The automatic reply as it would be after the call: the stored one with the call's changes applied. */
  autoresponder(args: Record<string, unknown>): Promise<AutoresponderRule | undefined>;
  /** The rule set_rule would store, and where it comes from (a proposal, a stored rule, or the call itself). */
  rule(args: Record<string, unknown>): Promise<{ effective: EffectiveRule; from?: { kind: "proposal" | "existing rule"; id: string } } | undefined>;
  /** What a real apply_rules would touch, counted per rule by a dry run of the planning step. */
  applyPlan(args: Record<string, unknown>): Promise<{ rules: Array<{ name: string; actions: unknown; matches: number }>; total: number; limit: number; digest: string } | undefined>;
  /** A bulk call's `match` read by the parser the handler uses; throws what the handler would refuse. */
  filter?(match: Record<string, unknown>, folder: string): SearchEmailsInput;
  /** Messages in the folder that match the call's filter, from the local index; no count when the index has nothing for the folder. */
  matches(name: string, args: Record<string, unknown>): Promise<{ count?: number; subjects: string[] } | undefined>;
  /** The files attachmentPaths names, checked by the same guards as the call itself but not read: real path, name and size, or why they are refused. */
  attachmentFiles?(args: Record<string, unknown>): Promise<{ files: Array<{ path: string; filename: string; size: number }>; error?: string; errorData?: unknown } | undefined>;
  unsubscribe(emailId: string): Promise<{ mailto?: string; host?: string; subject?: string; body?: string; warning?: string; unclear?: boolean } | undefined>;
  /** The headers of the message import_email would write into the mailbox. */
  imported?(args: Record<string, unknown>): Promise<{ folder: string; from?: string; to?: string; subject?: string; bytes: number } | undefined>;
  invite(emailId: string): Promise<{ organizer?: string; summary?: string; mismatch?: boolean } | undefined>;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/** A digest of a file's text that the question counted (a vCard file to import). */
export const contentDigest = sha256;

/** A digest of the content of a draft that is sent, scheduled or deleted: the question and the handler compute it the same way. */
export function draftApprovalDigest(draft: DigestableDraft): string {
  return sha256(JSON.stringify([
    draft.to, draft.cc, draft.bcc, draft.subject, draft.body, Boolean(draft.isHtml), draft.priority ?? null, draft.replyTo ?? null, draft.from ?? null,
    draft.inReplyTo ?? null, draft.references ?? [],
    (draft.attachments ?? []).map((file) => [file.filename, file.contentType ?? null, file.cid ?? null, file.contentDisposition ?? null, sha256(file.content)]),
  ]));
}

/** A digest of the changes an approved plan applies (which message, which action, which target). */
export function planApprovalDigest(items: ReadonlyArray<Pick<PlanItemForApproval, "n" | "action" | "emailId" | "target">>): string {
  return sha256(JSON.stringify(items.map((item) => [item.n, item.emailId ?? null, item.action, item.target ?? null])));
}

const stable = (value: unknown) => JSON.stringify(value, (_, inner) => (isRecord(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b))) : inner));

/** A digest of an automatic reply as it is stored (not when it was written or switched on). */
export function autoresponderApprovalDigest(rule: AutoresponderRule): string {
  const { updatedAt: _updated, activatedAt: _activated, ...rest } = rule;
  return sha256(stable(rest));
}

/** A digest of the rule set_rule stores: its name, whether it is on, its conditions and its actions. */
export const ruleApprovalDigest = (rule: EffectiveRule): string => sha256(stable(rule));

// What the person was shown, kept on the call's own argument object under a symbol: JSON from a client cannot carry a
// symbol key, so the model can neither set nor forge it, and it is not an argument (not listed, not audited, not ignored-noted).
// `digest` is undefined when the stored content could not be read for the question; nothing then matches it.
// `store` (vcard only): a digest of what the import would store, which the contact service recomputes inside its lock.
type Bound = { kind: "draft" | "plan" | "vcard" | "autoresponder" | "rule" | "contact"; digest: string | undefined; store?: string };
const APPROVED = Symbol("approved content");
type Marked = Record<string | symbol, unknown>;

const LOOKUP_MS = 5_000;
async function within<T>(work: () => Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work(), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LOOKUP_MS); })]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SHOWN_MESSAGES = 3;
const SHOWN_DRIVE_LINKS = 5;
const MAX_MESSAGE_CHARS = 1500;
// A question about mail that goes out names every recipient: it is never cut, and a call that does not fit is refused.
const SENDS = new Set(["send_email", "send_test_email", "reply_to_email", "reply_all_email", "forward_email", "send_draft", "schedule_draft"]);
const MAX_SEND_MESSAGE_CHARS = 4000;
const BODY_SHOWN = 300;
const RULE_BODY_SHOWN = 200;
// Questions that name every target: a part left off the end is a change the person did not see, so these are refused rather than cut.
const COMPLETE_QUESTIONS: Record<string, { cap: number; tooLong: string }> = {
  set_autoresponder: { cap: 16000, tooLong: "the automatic reply and its rules are too long to show the person in full. Use fewer or shorter rules." },
  approve_plan: { cap: 16000, tooLong: "the plan has too many changes to show the person in full. Approve it in parts with `items`." },
  unsubscribe_sender: { cap: 8000, tooLong: "the unsubscribe mail the message asks for is too long to show the person in full." },
  apply_rules: { cap: 8000, tooLong: "too many rules to show the person in full. Run one rule at a time with `ruleId`." },
  set_rule: { cap: 5000, tooLong: "the rule is too long to show the person in full. Use shorter conditions." },
};
// These carry a block (the reply text, a rule's conditions and actions) that the person needs to read in full.
const LONG_QUESTIONS = new Set(["respond_to_invite", "bulk_move", "bulk_delete", "bulk_update_flags"]);
const MAX_LONG_MESSAGE_CHARS = 2500;
// A question that lists files read from disk: every path must be on screen, so it is never cut; if it does not fit the call is refused.
const MAX_FILES_MESSAGE_CHARS = 4000;
// The server's own refusal of a file call (an unset folder, a file over the limit) carries the steps the assistant must pass on, so it
// is relayed nearly whole: more than the longest template plus a 300-character name and a 500-character path, and still bounded.
const MAX_FILE_REFUSAL_CHARS = 4000;
const MAX_REFUSAL_CHARS = 400;
// A path or file name longer than this is not shown cut (a long path could hide the real file name): the call is refused instead.
const FILE_PATH_WIDTH = 500;
const FILE_NAME_WIDTH = 300;
// A contact question puts what the call does first and the people it started from last, so that a cut only ever takes the
// tail; an import lists up to 20 cards after its summary and may still be cut in the rows (the summary, the effect and the
// "More" line come before them).
const MAX_CONTACT_MESSAGE_CHARS = 7000;
const MAX_IMPORT_MESSAGE_CHARS = 5000;

function whenText(when: unknown): string {
  if (!isRecord(when)) return "no condition";
  const parts: string[] = [];
  if (strings(when.from).length) parts.push(`from ${listed(strings(when.from), 3)}`);
  if (strings(when.subjectContains).length) parts.push(`subject contains ${listed(strings(when.subjectContains), 3)}`);
  parts.push(`in ${quoted(when.folder ?? "INBOX", 60)}`);
  if (when.olderThanDays !== undefined) parts.push(`older than ${quoted(when.olderThanDays, 10)} days`);
  if (when.hasAttachment !== undefined) parts.push(when.hasAttachment === true ? "with an attachment" : "without an attachment");
  if (when.automated !== undefined) parts.push(when.automated === true ? "list and automatic mail only" : "mail from people only");
  if (when.unread === true) parts.push("unread only");
  return parts.join("; ");
}
function actionsText(actions: unknown): string {
  if (!isRecord(actions)) return "nothing";
  const parts: string[] = [];
  if (strings(actions.forwardTo).length) parts.push(`forward to ${listed(strings(actions.forwardTo), MAX_FORWARD_RECIPIENTS, ADDRESS_WIDTH)}`);
  if (actions.forwardNote !== undefined) parts.push(`note ${quoted(actions.forwardNote, 120)}`);
  if (actions.label !== undefined) parts.push(`label ${quoted(actions.label, 40)}`);
  if (actions.markRead === true) parts.push("mark read");
  if (actions.moveTo !== undefined) parts.push(`move to ${quoted(actions.moveTo, 60)}`);
  if (actions.archive === true) parts.push("archive");
  if (actions.trash === true) parts.push("move to Trash");
  if (actions.delete === true) parts.push("delete for good");
  return parts.length ? parts.join("; ") : "nothing";
}

/** Whether the automatic reply would also go to someone who is not in the user's contacts (never written to). */
function answersStrangers(rule: AutoresponderRule): string {
  if (!rule.enabled) return "no (switched off)";
  const rules = rule.rules ?? [];
  if (!rule.body && !rule.bodies && !rules.some((candidate) => candidate.action !== "skip" && candidate.body)) return "no (there is no reply text)";
  let conditional = false;
  for (const candidate of rules) {
    if (candidate.known === "yes") continue;
    if (!candidate.from?.length && !candidate.subjectContains?.length) return candidate.action !== "skip" ? "yes" : conditional ? "only mail matching a rule" : "no";
    if (candidate.action !== "skip") conditional = true;
  }
  return "yes";
}

// The filter of a bulk call as the handler's own parser read it (lookups.filter).
function matchText(input: SearchEmailsInput): string {
  const parts: string[] = [];
  if (input.from !== undefined) parts.push(`from ${quoted(input.from, 100)}`);
  if (input.subject !== undefined) parts.push(`subject contains ${quoted(input.subject, 100)}`);
  if (input.query !== undefined) parts.push(`text contains ${quoted(input.query, 100)}`);
  if (input.dateFrom !== undefined) parts.push(`since ${quoted(input.dateFrom, 40)}`);
  if (input.dateTo !== undefined) parts.push(`before ${quoted(input.dateTo, 40)}`);
  if (input.isRead !== undefined) parts.push(input.isRead ? "read" : "unread");
  if (input.isStarred !== undefined) parts.push(input.isStarred ? "starred" : "not starred");
  if (input.sizeLarger !== undefined) parts.push(`larger than ${input.sizeLarger} bytes`);
  if (input.sizeSmaller !== undefined) parts.push(`smaller than ${input.sizeSmaller} bytes`);
  return parts.join("; ");
}

/** The text the person sees. Every dynamic piece is a quoted, cleaned, single-line value after a fixed label. */
export async function buildApprovalMessage(name: string, args: Record<string, unknown>, lookups: ApprovalLookups): Promise<string> {
  return (await buildApproval(name, args, lookups)).message;
}

async function buildApproval(name: string, args: Record<string, unknown>, lookups: ApprovalLookups): Promise<{ message: string; bound?: Bound; refused?: string; refusedCap?: number; refusedData?: unknown }> {
  let bound: Bound | undefined;
  let refused: string | undefined;
  let refusedCap = MAX_REFUSAL_CHARS;
  let refusedData: unknown;
  const lines: string[] = [`Approve ${name}?`, `Account: ${quoted(lookups.account(args))}`];
  const add = (label: string, text: string | undefined) => { if (text) lines.push(`${label}: ${text}`); };
  const recipients = (label: string, values: unknown) => { const list = addresses(values); if (list.length) add(label, listed(list)); };
  const message = async (label: string, id: unknown) => {
    if (typeof id !== "string" || !id) return;
    const subject = await within(() => lookups.subject(id));
    add(label, `${quoted(id, 80)}${subject === undefined ? "" : ` subject ${quoted(subject)}`}`);
  };
  const messages = async (ids: string[]) => {
    add("Messages", String(ids.length));
    for (const id of ids.slice(0, SHOWN_MESSAGES)) await message("Message", id);
  };
  // Files that attachmentPaths reads from disk: where they really are, under what name, how big. Shown in full or not at all:
  // a value too long to show whole (it could hide the real file name) refuses the call, and so does a lookup that did not finish.
  let filesShown = false;
  const whole = (value: string, width: number, tooLong = `a file path or name is longer than ${width} characters, too long to show the person in full (a long path can hide the real file name). Use a shorter path or name.`): string => {
    const cleaned = cleanForPrompt(value, Number.MAX_SAFE_INTEGER);
    if ([...cleaned].length > width) refused ??= tooLong;
    return JSON.stringify(cleaned);
  };
  // Every recipient of mail that goes out, each in full.
  const everyone = (label: string, list: string[]) => {
    if (list.length) add(label, list.map((address) => whole(address, ADDRESS_WIDTH, `a recipient address is longer than ${ADDRESS_WIDTH} characters.`)).join(", "));
  };
  // The address the mail goes out from, and under which name.
  const sending = (from: unknown, draftFrom?: string) => {
    lines[1] = `Account: ${quoted(lookups.sender?.(name, args, draftFrom) ?? lookups.account(args), ADDRESS_WIDTH)}`;
    add("Send as", typeof from === "string" && from.trim() ? quoted(from, ADDRESS_WIDTH) : undefined);
    add("From name", typeof args.fromName === "string" && args.fromName.trim() ? quoted(args.fromName) : undefined);
  };
  // The start of the text that goes out, with its length so that the person knows how much more there is.
  const excerpt = (value: unknown) => add("Text", typeof value === "string" && value ? `${quoted(value, BODY_SHOWN)} (${[...value].length} characters)` : "none");
  const written = () => (typeof args.markdownBody === "string" && args.markdownBody.trim() ? args.markdownBody : args.body);
  const files = async () => {
    if (!Array.isArray(args.attachmentPaths) || args.attachmentPaths.length === 0) return;
    filesShown = true;
    const found = await within(async () => lookups.attachmentFiles?.(args));
    if (!found) { refused = "the attached files could not be checked in time (or at all), so the person could not be shown what would be attached. Try again."; return; }
    if (found.error) { refused = found.error; refusedCap = MAX_FILE_REFUSAL_CHARS; refusedData = found.errorData; return; }
    add("Files from this computer", `${found.files.length}, ${found.files.reduce((sum, file) => sum + file.size, 0)} bytes in total`);
    for (const file of found.files) add("File", `${whole(file.path, FILE_PATH_WIDTH)} sent as ${whole(file.filename, FILE_NAME_WIDTH)}, ${file.size} bytes`);
  };
  // Files given in the call itself (base64), each by name and size.
  const inline = () => {
    const list = (Array.isArray(args.attachments) ? args.attachments : []).filter(isRecord);
    if (!list.length) return;
    const size = (file: Record<string, unknown>) => (typeof file.content === "string" ? Buffer.byteLength(file.content.replace(/\s/g, ""), "base64") : 0);
    add("Attachments", `${list.length}, ${list.reduce((sum, file) => sum + size(file), 0)} bytes in total`);
    for (const file of list) add("Attachment", `${whole(String(file.filename ?? ""), FILE_NAME_WIDTH)}, ${size(file)} bytes`);
  };
  // What a stored draft carries when it goes out: names, sizes, and the file each one was read from, if any.
  const draftAttachments = (list: DigestableDraft["attachments"]) => {
    if (!list?.length) return;
    filesShown ||= list.some((file) => file.sourcePath);
    add("Attachments", `${list.length}, ${list.reduce((sum, file) => sum + Buffer.byteLength(file.content, "base64"), 0)} bytes in total`);
    for (const file of list) add("Attachment", `${whole(file.filename, FILE_NAME_WIDTH)}, ${Buffer.byteLength(file.content, "base64")} bytes${file.sourcePath ? `, read from this computer: ${whole(file.sourcePath, FILE_PATH_WIDTH)}` : ""}`);
  };
  // How many messages a filter or a folder covers, from the local index, which may lag behind the mailbox.
  const counted = async () => {
    const found = await within(() => lookups.matches(name, args));
    add("Messages matched", found?.count === undefined ? "count unknown (the local index has nothing for this folder)" : `${found.count} (local index, may be out of date)`);
    if (found?.subjects.length) add("First subjects (untrusted mail text)", found.subjects.map((subject) => quoted(subject, 60)).join(", "));
  };

  // What a bulk call acts on: the ids, or the folder, the filter and how many it covers.
  const bulkTargets = async () => {
    const ids = [...new Set(strings(args.emailIds))];
    if (ids.length) { await messages(ids); return; }
    if (!isRecord(args.match)) { add("Messages", "chosen by a filter"); return; }
    const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder : "INBOX";
    add("Folder", quoted(folder, 200));
    try {
      add("Filter", matchText(lookups.filter?.(args.match, folder) ?? (args.match as SearchEmailsInput)));
    } catch (error) {
      refused ??= error instanceof Error ? error.message : String(error);
      return;
    }
    await counted();
  };
  const moveTo = (folder: unknown, fallback?: string) => add("Move to", typeof folder === "string" && folder.trim() ? quoted(folder, 200) : fallback);

  switch (name) {
    case "send_email":
      everyone("To", addresses(args.to)); everyone("Cc", addresses(args.cc)); everyone("Bcc", addresses(args.bcc));
      everyone("Reply-To", addresses(args.replyTo));
      sending(args.from);
      add("Subject", quoted(args.subject));
      inline();
      await files();
      excerpt(written());
      break;
    case "send_test_email":
      everyone("To", addresses(args.to)); sending(args.from);
      if (typeof args.customMessage === "string" && args.customMessage) add("Message", quoted(args.customMessage, BODY_SHOWN));
      break;
    case "reply_to_email":
    case "reply_all_email": {
      await message("Replying to", args.emailId);
      const target = await within(() => lookups.target(name, args));
      if (target) {
        everyone("To", target.to); everyone("Cc", target.cc); everyone("Bcc", target.bcc);
        // Where answers go can be somewhere else than where the mail came from.
        if (target.replyTo?.length && addressSet(target.replyTo) !== addressSet(target.from ?? [])) add("Reply-To differs from sender", `Reply-To ${listed(target.replyTo)}, sender ${listed(target.from ?? [])}`);
      } else {
        refused = "the recipients of this reply could not be worked out (the message could not be read in time), so the person could not be shown who it would go to.";
      }
      sending(args.from);
      inline();
      await files();
      excerpt(written());
      break;
    }
    case "forward_email": {
      await message("Forwarding", args.emailId);
      const target = await within(() => lookups.target(name, args));
      everyone("To", target ? target.to : addresses(args.to)); everyone("Cc", target ? target.cc : addresses(args.cc)); everyone("Bcc", target ? target.bcc : addresses(args.bcc));
      sending(args.from);
      inline();
      await files();
      excerpt(written());
      break;
    }
    case "create_draft":
    case "update_draft":
    case "create_reply_draft":
    case "create_forward_draft":
    case "create_thread_reply_draft":
      // Asked about when it reads files from disk or after a high-risk message: the person sees what goes into the draft.
      if (name === "update_draft") add("Draft", quoted(args.draftId, 80));
      else if (name === "create_reply_draft") await message("Replying to", args.emailId);
      else if (name === "create_forward_draft") await message("Forwarding", args.emailId);
      else if (name === "create_thread_reply_draft") add("Reply to thread", quoted(args.threadId, 80));
      recipients("To", args.to); recipients("Cc", args.cc); recipients("Bcc", args.bcc);
      add("Subject", typeof args.subject === "string" ? quoted(args.subject) : undefined);
      if (Array.isArray(args.driveLinks) && args.driveLinks.length > 0) {
        const urls = args.driveLinks.slice(0, SHOWN_DRIVE_LINKS).map((link) => quoted((link as { url?: unknown } | null)?.url, 120));
        const more = args.driveLinks.length - urls.length;
        add("Drive links", `${urls.join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
      }
      if (!Array.isArray(args.attachmentPaths) || args.attachmentPaths.length === 0) excerpt(written());
      await files();
      break;
    case "send_draft":
    case "schedule_draft":
    case "delete_draft": {
      const draftId = typeof args.draftId === "string" ? args.draftId : "";
      const draft = draftId ? await within(() => lookups.draft(draftId)) : undefined;
      bound = { kind: "draft", digest: draft ? draftApprovalDigest(draft) : undefined };
      add("Draft", quoted(draftId, 80));
      // Before the attachment lines, so the length cap can never cut it off.
      if (name === "schedule_draft") add("Send at", quoted(args.sendAt, 40));
      if (name === "delete_draft" && normalizeBoolean(args.deleteRemote, false) && (!draft || draft.remoteDraft?.emailId)) add("Also deletes", "its copy in the Proton Drafts folder");
      // Deleting is not sending: neither every recipient nor the files are listed, so a draft that cannot be shown whole
      // can still be deleted.
      if (draft && name === "delete_draft") { recipients("To", draft.to); recipients("Cc", draft.cc); recipients("Bcc", draft.bcc); add("Subject", quoted(draft.subject)); }
      else if (draft) {
        everyone("To", draft.to); everyone("Cc", draft.cc); everyone("Bcc", draft.bcc);
        everyone("Reply-To", addresses(draft.replyTo));
        sending(draft.from, draft.from);
        add("Subject", quoted(draft.subject));
        draftAttachments(draft.attachments);
        excerpt(draft.body);
      }
      break;
    }
    case "respond_to_invite": {
      await message("Invitation", args.emailId); add("Response", quoted(args.response, 40));
      const invite = typeof args.emailId === "string" ? await within(() => lookups.invite(args.emailId as string)) : undefined;
      if (invite) {
        add("Organiser (from the invitation, untrusted)", invite.organizer ? quoted(invite.organizer, ADDRESS_WIDTH) : "unknown");
        if (invite.mismatch) add("Warning", "the organiser is not at the domain this message came from; the answer goes to the organiser");
        add("Event (from the invitation, untrusted)", invite.summary ? quoted(invite.summary, 80) : undefined);
      } else add("Organiser", "unknown (the invitation could not be read)");
      if (typeof args.comment === "string" && args.comment.trim()) add("Comment sent with it", quoted(args.comment, 1000));
      break;
    }
    case "unsubscribe_sender": {
      await message("Message", args.emailId);
      const info = typeof args.emailId === "string" ? await within(() => lookups.unsubscribe(args.emailId as string)) : undefined;
      add("Unsubscribe by", !info ? "unknown (the message could not be read)"
        : info.mailto ? `mail to ${quoted(info.mailto, ADDRESS_WIDTH)} (from the message, untrusted)`
        : info.host ? `a link on ${quoted(info.host, 80)}, which this server does not open (from the message, untrusted)`
        : info.unclear ? "nothing: the List-Unsubscribe header is not one clean mailto address"
        : "nothing: the message has no List-Unsubscribe header");
      if (info?.mailto) {
        add("Warning", info.warning);
        add("Subject sent (from the message, untrusted)", quoted(info.subject, 200));
        add("Text sent (from the message, untrusted)", quoted(info.body, 2000));
      }
      break;
    }
    case "trash_email":
    case "delete_email":
      await message("Message", args.emailId);
      break;
    case "delete_thread":
      await message("Thread of", args.messageId); add("Permanently", normalizeBoolean(args.permanent, false) ? "yes" : "no");
      break;
    case "move_email":
    case "restore_email":
      moveTo(args.targetFolder, name === "restore_email" ? "where it came from, else INBOX" : undefined);
      await message("Message", args.emailId);
      break;
    case "move_thread":
      moveTo(args.destination);
      await message("Thread of", args.messageId);
      break;
    case "bulk_move":
      moveTo(args.targetFolder);
      await bulkTargets();
      break;
    case "bulk_delete":
      add("Permanently", normalizeBoolean(args.permanent, false) ? "yes" : "no");
      await bulkTargets();
      break;
    case "batch_email_action": {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      add("Action", quoted(action, 40));
      if (action === "move" || action === "restore") moveTo(args.targetFolder);
      await messages([...new Set(strings(args.emailIds))]);
      break;
    }
    case "apply_thread_action":
      add("Action", quoted(args.action, 40));
      moveTo(args.targetFolder);
      await message("Thread of", args.threadId);
      break;
    case "empty_folder":
      add("Empty folder", quoted(args.folder, 80)); await counted();
      break;
    case "delete_folder":
      add("Delete folder", quoted(args.path, 80)); await counted();
      break;
    case "delete_label":
      add("Delete label", quoted(args.name, 80));
      break;
    case "delete_template":
      add("Delete template", quoted(args.id, 80));
      break;
    case "set_rule": {
      const found = await within(() => lookups.rule(args));
      bound = { kind: "rule", digest: found ? ruleApprovalDigest(found.effective) : undefined };
      if (!found) {
        add("Rule", typeof args.name === "string" ? quoted(args.name, 80) : typeof args.id === "string" ? quoted(args.id, 80) : typeof args.proposalId === "string" ? quoted(args.proposalId, 80) : undefined);
        add("Effect", "may forward mail to another address (the stored rule or proposal could not be read)");
        break;
      }
      const { effective } = found;
      add("Rule", effective.name ? quoted(effective.name, 80) : "unnamed");
      if (found.from) add("From", `${found.from.kind} ${quoted(found.from.id, 80)}`);
      add("When", whenText(effective.when)); add("Actions", actionsText(effective.actions));
      if (isRecord(effective.actions) && strings(effective.actions.forwardTo).length) add("Forwarding", `at most ${FORWARD_DAILY_LIMIT} messages a day; it sends them by itself without asking each time, only mail that arrives after it is switched on`);
      add("Switched on", effective.enabled ? "yes" : "no");
      break;
    }
    case "set_autoresponder": {
      const rule = await within(() => lookups.autoresponder(args));
      bound = { kind: "autoresponder", digest: rule ? autoresponderApprovalDigest(rule) : undefined };
      if (!rule) { add("Effect", "changes the automatic reply, which can send mail by itself (the result could not be worked out)"); break; }
      add("Automatic reply", rule.enabled ? "on" : "off"); add("Mode", rule.mode ?? "send");
      add("Answers people outside your contacts", answersStrangers(rule));
      // Which texts below are shown only in part.
      const cut: string[] = [];
      const shortened = (label: string, value: unknown, max: number): string => {
        const length = [...String(value ?? "")].length;
        if (length > max) cut.push(`${label} (${length} characters)`);
        return quoted(value, max);
      };
      add("Reply subject", shortened("reply subject", rule.subject, 120)); add("Reply text", rule.body ? shortened("reply text", rule.body, 300) : "none");
      for (const [language, text] of Object.entries(rule.subjects ?? {})) add(`Subject in ${cleanForPrompt(language, 10)}`, shortened(`subject in ${cleanForPrompt(language, 10)}`, text, 120));
      for (const [language, text] of Object.entries(rule.bodies ?? {})) add(`Text in ${cleanForPrompt(language, 10)}`, shortened(`text in ${cleanForPrompt(language, 10)}`, text, 100));
      // Both are written into the replies, and go to whoever writes in.
      if (rule.returnDate) add("Return date", quoted(rule.returnDate, 100));
      if (rule.backupContact) add("Backup contact", quoted(rule.backupContact, 200));
      if (rule.startsAt || rule.endsAt) add("Window", `from ${rule.startsAt ? quoted(rule.startsAt, 40) : "now"} to ${rule.endsAt ? quoted(rule.endsAt, 40) : "no end"}${rule.timezone ? ` (${quoted(rule.timezone, 40)})` : ""}`);
      if (rule.outsideHours) add("Only outside hours", `days ${strings(rule.outsideHours.days).join(",")}, ${quoted(rule.outsideHours.from, 10)} to ${quoted(rule.outsideHours.to, 10)}`);
      add("Limits", `each sender at most once in ${rule.replyEveryDays} days; at most ${rule.dailyLimit ?? 50} a day`);
      if (rule.outgoingNote) add("Note added to every mail sent", shortened("note", rule.outgoingNote, 100));
      if (cut.length) add("Shown only in part", cut.join(", "));
      const matchRules = rule.rules ?? [];
      if (matchRules.length) add("Rules", String(matchRules.length));
      matchRules.forEach((candidate, index) => {
        const parts: string[] = [candidate.action];
        if (candidate.from?.length) parts.push(`from ${listed(candidate.from, 3)}`);
        if (candidate.subjectContains?.length) parts.push(`subject contains ${listed(candidate.subjectContains, 3)}`);
        if (candidate.known) parts.push(candidate.known === "yes" ? "people you have written to" : "people you have not written to");
        if (candidate.action !== "skip") {
          parts.push(candidate.subject === undefined ? "with the reply subject above" : `subject ${quoted(candidate.subject, 120)}`);
          parts.push(candidate.body ? `text ${quoted(candidate.body, RULE_BODY_SHOWN)} (${[...candidate.body].length} characters)` : "with the reply text above");
        }
        add(`Rule ${index + 1}`, `${quoted(candidate.name ?? "", 40)} ${parts.join(", ")}`);
      });
      break;
    }
    case "apply_rules": {
      add("Rule", typeof args.ruleId === "string" ? quoted(args.ruleId, 80) : "all enabled rules");
      const plan = await within(() => lookups.applyPlan(args));
      if (!plan?.digest) { refused = "the rule execution plan could not be calculated."; break; }
      bound = { kind: "plan", digest: plan.digest };
      add("Messages matched", String(plan.total));
      if (plan.total > plan.limit) add("This run covers", `the first ${plan.limit}`);
      for (const [index, rule] of plan.rules.entries()) add(`Rule ${index + 1}`, `${quoted(rule.name, 40)} matches ${rule.matches} messages: ${actionsText(rule.actions)}`);
      break;
    }
    case "import_email": {
      const found = await within(async () => lookups.imported?.(args));
      if (!found) { refused = "the message to import could not be read, so the person could not be shown what would be written into the mailbox."; break; }
      add("Into folder", quoted(found.folder, 200));
      add("Effect", "writes a message that will look like received mail; rules and the automatic reply can act on it");
      add("From (as written in the message)", quoted(found.from, ADDRESS_WIDTH));
      add("To (as written in the message)", quoted(found.to, ADDRESS_WIDTH));
      add("Subject", quoted(found.subject));
      add("Size", `${found.bytes} bytes`);
      break;
    }
    case "set_contact": {
      add("Address", quoted(args.address, ADDRESS_WIDTH));
      for (const [label, tags] of [["Add tags", strings(args.addTags)], ["Remove tags", strings(args.removeTags)]] as const) if (tags.length) add(label, listed(tags));
      if (typeof args.mergeWith === "string" && args.mergeWith.trim()) add("Merge with", quoted(args.mergeWith, ADDRESS_WIDTH));
      // Everything below is what the contact store itself says it would store: the same code as the call, run on a copy.
      const preview: ContactPreview | undefined = await within(() => lookups.contactPreview(args));
      bound = { kind: "contact", digest: preview && !preview.refused ? contactPreviewDigest(preview) : undefined };
      const unmerge = normalizeBoolean(args.unmerge, false);
      // The notes are typed text with a length of their own: they come after the effect lines and before the people the call
      // started from, and they get what is left of the cap (the effect lines are bounded, see personText, so there is always some).
      let notesAdded = false;
      const addNotes = () => {
        if (notesAdded || args.notes === undefined) return;
        notesAdded = true;
        const notes = args.notes === null || args.notes === "" ? undefined : String(args.notes);
        if (notes === undefined) {
          add("Notes", "cleared");
          return;
        }
        // What would be stored, as stored (newlines show as \n in the quoted line); N of M counts that text, so N < M means cut.
        const storedChars = [...cleanContactText(notes, CONTACT_NOTES_MAX, true).replace(/[\u2028\u2029]/g, " ")];
        const room = MAX_CONTACT_MESSAGE_CHARS - lines.join("\n").length - "\nNotes: ".length - NOTES_REMARK_ROOM;
        let shown = storedChars.slice(0, NOTES_SHOWN);
        while (shown.length > 0 && JSON.stringify(shown.join("")).length > room) shown = shown.slice(0, Math.floor(shown.length * 0.9));
        const typedChars = [...cleanContactText(notes, 1_000_000, true)].length;
        const remarks = [
          shown.length < storedChars.length ? `shown cut at ${shown.length} of ${storedChars.length} characters; the whole text is stored` : "",
          typedChars > storedChars.length ? `what was typed is ${typedChars} characters and only the first ${storedChars.length} are stored` : "",
        ].filter(Boolean);
        add("Notes", `${JSON.stringify(shown.join(""))}${remarks.length ? ` (${remarks.join("; ")})` : ""}`);
      };
      if (!preview) {
        // Not asked: a yes to something that cannot be shown could never be bound to what is stored, and the call would only fail afterwards.
        refused = "what this call would store could not be worked out (the contact store could not be read, or it is locked by another process), so there is nothing to show you and nothing was changed.";
        add("Effect", "unknown (the contact store could not be read)");
        // What was typed, as given: all there is to show.
        if (args.displayName !== undefined) add("Display name given", args.displayName === null ? "null (clear it)" : quoted(args.displayName, CONTACT_NAME_MAX));
        if (Array.isArray(args.aliases)) add("Aliases given", args.aliases.length ? listed(strings(args.aliases), args.aliases.length) : "[] (clear them)");
        if (unmerge) add("Unmerge", "yes");
      } else if (preview.refused) {
        refused = preview.refused;
        add("This call will be refused", quoted(preview.refused, 400));
      } else {
        const holder = unmerge ? preview.after.splitFrom : preview.after.contact;
        if (args.displayName !== undefined) {
          const typed = typeof args.displayName === "string" ? args.displayName : "";
          add("Display name", `${holder?.name ? storedName(holder) : "cleared"}${typed !== (holder?.name ?? "") ? CHANGED : ""}`);
        }
        if (Array.isArray(args.aliases)) {
          const stored = holder?.aliases ?? [];
          const typed = args.aliases.map(String);
          add("Aliases", `${stored.length ? listed(stored, MAX_SHOWN_ALIASES) : "cleared"}${JSON.stringify(typed) !== JSON.stringify(stored) ? CHANGED : ""}`);
        }
        // The effect first (it must never be what a length cut takes away), the people it started from last.
        const merging = typeof args.mergeWith === "string" && args.mergeWith.trim() !== "";
        if (merging) {
          add("Primary address after the merge", holder?.addresses[0] ? quoted(holder.addresses[0], ADDRESS_WIDTH) : "none");
          add("Name after the merge", storedName(holder));
        }
        if (unmerge) {
          add("Unmerge", "yes");
          add("Split out", quoted(preview.target ?? args.address, ADDRESS_WIDTH));
          add("Stays behind", personText(preview.after.splitFrom, "no one: nothing is left to store for the remaining address"));
        } else {
          add("After the call", personText(preview.after.contact, "nothing is stored for this address any more"));
        }
        if (preview.droppedOrganisation) {
          add("Organisation not kept", `${quoted(preview.droppedOrganisation, ORG_WIDTH)} (the merged person's; the first person's stays, and set_contact cannot set an organisation)`);
        }
        // Room for the notes is kept only when the call has notes to show.
        const notesRoom = typeof args.notes === "string" && args.notes !== "" ? NOTES_SHOWN * 2 + NOTES_REMARK_ROOM : 0;
        if (lines.join("\n").length > MAX_CONTACT_MESSAGE_CHARS - notesRoom) {
          refused = "what this call would store is too long to show you in full, so there is nothing safe to ask about and nothing was changed.";
        }
        addNotes();
        if (merging) {
          add("Person of address", personText(preview.before.address, "nothing stored yet"));
          add("Person of mergeWith", personText(preview.before.mergeWith, "nothing stored yet"));
        }
      }
      addNotes();
      break;
    }
    case "import_contacts": {
      const path = typeof args.path === "string" ? args.path : "";
      const looked = path ? await within(() => lookups.vcard(path, args)) : undefined;
      // A mistake the caller can fix (a relative path, the wrong extension, a missing or too large file, an unknown account) comes with its own reason.
      const fixable = looked && "refused" in looked ? looked.refused : undefined;
      const file = looked && !("refused" in looked) ? looked : undefined;
      bound = { kind: "vcard", digest: file?.digest, store: file ? importPreviewDigest(file) : undefined };
      add("File", quoted(basename(path), 80)); add("Cards", file ? String(file.cards) : "unknown (the file could not be read)");
      if (!file) {
        // As for set_contact: nothing to show, nothing to bind a yes to.
        refused = fixable ?? "the file could not be read in time, or what it would add to the contacts could not be worked out, so there is nothing to show you and nothing was imported.";
      } else {
        add("Effect", `adds ${file.outcome.added} people, adds to ${file.outcome.updated} existing ones, leaves ${file.outcome.unchanged} cards as they are`);
        // The rows that fit under the cap are listed and counted; the "More" line, before them, counts the rest of the cards.
        const rows = file.rows.map((row, index) => `Person ${index + 1}: ${importRowText(row)}`);
        let room = MAX_IMPORT_MESSAGE_CHARS - lines.join("\n").length - 120;
        let shown = 0;
        for (const row of rows) {
          if (room < row.length + 1) break;
          room -= row.length + 1;
          shown += 1;
        }
        if (file.total > shown) add("More", `and ${file.total - shown} more cards after the first ${shown}`);
        // The first people as the store would hold them after the import (from the contact service's own dry run).
        lines.push(...rows.slice(0, shown));
      }
      break;
    }
    case "approve_plan": {
      const planId = typeof args.planId === "string" ? args.planId : "";
      add("Plan", quoted(planId, 80));
      const items = planId ? await within(() => lookups.plan(planId, args)) : undefined;
      bound = { kind: "plan", digest: items ? planApprovalDigest(items) : undefined };
      if (items) {
        add("Changes", String(items.length));
        for (const item of items) add("Change", `${quoted(item.action, 40)}${item.target ? ` to ${quoted(item.target, 100)}` : ""} ${quoted(item.subject, 60)}`);
      }
      break;
    }
    default: {
      // Changes asked about only because a high-risk message was read: the call's own arguments.
      if (!FLAG_TOOLS.has(name)) {
        for (const [key, value] of Object.entries(args)) {
          if (key !== "confirmed" && value !== undefined) add(key, quoted(typeof value === "object" ? JSON.stringify(value) : value, 200));
        }
        if (typeof args.emailId === "string") await message("Message", args.emailId);
        break;
      }
      // update_message_flags, bulk_update_flags, flag_thread.
      add("Flags to add", listed(strings(args.flagsToAdd)));
      add("Flags to remove", listed(strings(args.flagsToRemove)));
      if (name === "bulk_update_flags") await bulkTargets();
      else if (typeof args.emailId === "string") await message("Message", args.emailId);
      else if (typeof args.messageId === "string") await message("Thread of", args.messageId);
    }
  }
  const text = lines.join("\n");
  const listsFiles = filesShown;
  if (listsFiles && !refused && text.length > MAX_FILES_MESSAGE_CHARS) {
    refused = name === "send_draft" || name === "schedule_draft"
      ? "this draft's attachments (names and the files they were read from) are too long to show the person in full, so it cannot be approved for sending. Remove some attachments or re-attach with shorter paths (update_draft), then try again."
      : "the attached file paths are too long to show the person in full. Attach fewer files, or use shorter paths.";
  }
  if (SENDS.has(name) && !refused && text.length > MAX_SEND_MESSAGE_CHARS) {
    refused = "the recipients and attachments are too many to show the person in full, so the call cannot be approved. Send to fewer recipients, or fewer files, at a time.";
  }
  const complete = COMPLETE_QUESTIONS[name];
  if (complete && !refused && text.length > complete.cap) refused = complete.tooLong;
  const cap = complete ? complete.cap : listsFiles || SENDS.has(name) ? MAX_FILES_MESSAGE_CHARS : name === "import_contacts" ? MAX_IMPORT_MESSAGE_CHARS : name === "set_contact" ? MAX_CONTACT_MESSAGE_CHARS : LONG_QUESTIONS.has(name) ? MAX_LONG_MESSAGE_CHARS : MAX_MESSAGE_CHARS;
  return { message: text.length > cap ? `${text.slice(0, cap - 1)}…` : text, bound, refused, refusedCap, refusedData };
}

export type ElicitingServer = Pick<Server, "elicitInput" | "getClientCapabilities">;

export function clientCanElicit(server: Pick<Server, "getClientCapabilities">): boolean {
  const elicitation = server.getClientCapabilities()?.elicitation;
  // An empty capability object means form support (the spec's backwards-compatible default).
  return Boolean(elicitation) && (elicitation?.form !== undefined || elicitation?.url === undefined);
}

const refuse = (text: string, data?: unknown) => new McpError(ErrorCode.InvalidRequest, `${text} Do not retry unless the user asks for it.`, data);

/**
 * Called by a handler that acts on stored content (a draft, a plan) with the content as it reads it now. When the person was
 * asked about this call, it must be what they were shown: anything else (the draft edited by a parallel update_draft, a plan
 * rewritten, content that could not be shown) is refused before anything is sent, scheduled, deleted or applied.
 * A call that was not asked about (approval off, a delegation grant) carries nothing and passes.
 */
export function assertApprovedContentUnchanged(args: Record<string, unknown>, kind: Bound["kind"], current: string, name: string): void {
  const bound = (args as Marked)[APPROVED] as Bound | undefined;
  if (!bound || bound.kind !== kind || bound.digest === current) return;
  throw refuse(`Not approved: the ${kind} changed after you were asked (or could not be shown to you), so ${name} did not run. Nothing was done. Look at it again and ask the user again.`);
}

/**
 * The digest of what the contact store would do, as the person was shown it: undefined when the call was not asked about
 * (nothing to check), null when it could not be shown (the call is then refused). `kind` is "contact" for set_contact and
 * "vcard" for import_contacts. The contact service compares it with its own result inside its lock.
 */
export function approvedStoreDigest(args: Record<string, unknown>, kind: "contact" | "vcard"): string | null | undefined {
  const bound = (args as Marked)[APPROVED] as Bound | undefined;
  if (!bound || bound.kind !== kind) return undefined;
  return (kind === "contact" ? bound.digest : bound.store) ?? null;
}

/** The refusal for a contact call whose store changed after the person was asked. */
export function staleContactRefusal(name: string): McpError {
  return refuse(`Not approved: the contacts changed after you were asked (or what ${name} would do could not be shown to you), so ${name} did not run. Nothing was done. Look at it again and ask the user again.`);
}

/**
 * The hook in front of every tool call. `off` does nothing at all. In `elicit` and `require` the model's own `confirmed` is
 * dropped, and for a call that needs approval the person is asked; their yes sets `confirmed` for the gate behind this one.
 * `elicit` on a client without elicitation changes nothing (today's behaviour); `require` refuses such a call.
 */
export async function applyApprovalPolicy(options: {
  mode: ApprovalMode;
  server: ElicitingServer;
  name: string;
  args: Record<string, unknown>;
  declared: ReadonlySet<string>;
  lookups: ApprovalLookups;
  timeoutSeconds?: number;
  tainted?: boolean;
}): Promise<void> {
  const { mode, server, name, args } = options;
  if (mode === "off") return;
  const capable = clientCanElicit(server);
  if (mode === "elicit" && !capable) return;
  delete args.confirmed;
  if (!needsApproval(name, args, options.declared, options.tainted)) return;
  if (!capable) {
    throw refuse(`${name} needs the user's approval and PROTONMAIL_APPROVAL=require, but this client does not support MCP elicitation, so the user cannot be asked. Use a client that supports it, or set PROTONMAIL_APPROVAL=elicit (or off) to go back to confirmed: true.`);
  }
  const seconds = options.timeoutSeconds ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS;
  const { message, bound, refused, refusedCap, refusedData } = await buildApproval(name, args, options.lookups);
  // A call that would be refused anyway is not put to the person: a yes would change nothing.
  if (refused) throw refuse(`${name} would be refused, so the user was not asked: ${cleanForPrompt(refused, refusedCap ?? MAX_REFUSAL_CHARS)}`, refusedData);
  let answer;
  try {
    answer = await server.elicitInput({ message, requestedSchema: { type: "object", properties: {} } }, { timeout: seconds * 1000 });
  } catch (error) {
    if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) throw refuse(`Not approved: the user did not answer within ${seconds} s, so ${name} was not run.`);
    throw refuse(`Not approved: the user could not be asked (${error instanceof Error ? cleanForPrompt(error.message, 200) : "unknown error"}), so ${name} was not run.`);
  }
  if (answer.action === "accept") {
    args.confirmed = true;
    if (bound) (args as Marked)[APPROVED] = bound;
    return;
  }
  throw refuse(answer.action === "decline" ? `Not approved: the user declined ${name}.` : `Not approved: the user dismissed the approval question for ${name}.`);
}
