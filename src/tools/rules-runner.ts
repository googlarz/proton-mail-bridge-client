import type { AccountBundle } from "../services/account-manager.js";
import type { DeferredChange, MailRule, PlannedChange, RuleLogEntry } from "../services/rules-service.js";
import { FORWARD_DAILY_LIMIT, planChanges } from "../services/rules-service.js";
import type { JournalItem } from "../services/undo-journal-service.js";
import type { EmailSummary, SendEmailInput, UndoSummary } from "../types/index.js";
import { labelMatchesFolder, parseEmailId } from "../utils/helpers.js";
import { isPurgedPath, isTrashPath } from "../utils/mail-security.js";
import { logger } from "../utils/logger.js";
import { ensureEmailActionAllowed, ensureMailboxWriteAllowed, ensureOutboundRecipientsAllowed, ensureSendAllowed } from "../utils/runtime-policy.js";
import { buildForwardText, prefixedSubject } from "./compose.js";
import { summarize } from "./undo.js";

// Carrying out what the rules planned: markers, labels, moves and forwards, through the same service methods the
// tools use and under the same runtime policy. A run by itself on new mail only does what is safe (never trash or
// delete, and a forward only where sending is allowed); a run that was asked for checks everything first.

export interface RunOptions {
  /** A run after a sync: each action the policy does not allow is skipped quietly instead of failing the run. */
  automatic: boolean;
  dryRun: boolean;
  /** At most this many messages. */
  limit: number;
}

export interface ChangeResult {
  id: string;
  from: string;
  subject: string;
  rules: string[];
  actions: string[];
  error?: string;
}

export interface RunResult {
  dryRun: boolean;
  messages: number;
  changed: number;
  failed: number;
  forwarded: number;
  skippedByPolicy: string[];
  results: ChangeResult[];
  /** A real run asked for by hand: how to put its moves, labels and marks back (undo_plan). */
  undo?: UndoSummary;
  /** The actions happened, but writing the rules' own log failed. */
  warning?: string;
}

/** After this many failed tries a message is given up on. */
const MAX_ATTEMPTS = 5;

const deferKey = (email: EmailSummary): string => email.messageId || email.id;

/** What a planned change would do; empty when the message is already as the rules want it. */
export function describe(change: PlannedChange): string[] {
  const did: string[] = [];
  for (const forward of change.forwardTo) did.push(`forward to ${forward.to.join(", ")}`);
  for (const label of change.label) did.push(`label ${label}`);
  if (change.markRead && !change.email.isRead) did.push("mark read");
  const d = change.disposition;
  if (d) did.push(d.kind === "move" ? `move to ${d.target}` : d.kind === "trash" ? "move to Trash" : d.kind === "delete" ? "delete for good" : "archive");
  return did;
}

/** The kinds of action a plan needs the policy to allow. */
export function requiredActions(plan: PlannedChange[]): Array<"mark_read" | "archive" | "move" | "trash" | "delete" | "label" | "forward"> {
  const needed = new Set<"mark_read" | "archive" | "move" | "trash" | "delete" | "label" | "forward">();
  for (const change of plan) {
    if (change.markRead && !change.email.isRead) needed.add("mark_read");
    if (change.label.length) needed.add("label");
    if (change.forwardTo.length) needed.add("forward");
    if (change.disposition) needed.add(change.disposition.kind === "move" ? "move" : change.disposition.kind);
    // A rule that files mail into Spam needs what trashing needs, like the move tools.
    if (change.disposition?.kind === "move" && isPurgedPath(change.disposition.target)) needed.add("trash");
  }
  return [...needed];
}

/** Throws the policy's own message when one of the needed actions is not allowed. */
export function assertPlanAllowed(bundle: AccountBundle, plan: PlannedChange[]): void {
  const runtime = bundle.config.runtime;
  for (const action of requiredActions(plan)) {
    if (action === "label") ensureMailboxWriteAllowed(runtime);
    else if (action === "forward") {
      ensureSendAllowed(runtime);
      for (const change of plan) {
        for (const forward of change.forwardTo) ensureOutboundRecipientsAllowed(runtime, bundle.config.smtp.username, forward.to);
      }
    } else ensureEmailActionAllowed(runtime, action);
  }
}

function allowed(bundle: AccountBundle, action: ReturnType<typeof requiredActions>[number], recipients?: string[]): boolean {
  try {
    const runtime = bundle.config.runtime;
    if (action === "label") ensureMailboxWriteAllowed(runtime);
    else if (action === "forward") {
      ensureSendAllowed(runtime);
      ensureOutboundRecipientsAllowed(runtime, bundle.config.smtp.username, recipients ?? []);
    } else ensureEmailActionAllowed(runtime, action);
    return true;
  } catch {
    return false;
  }
}

/** Forwards one message to `to`, with its attachments, the way forward_email does. */
export async function forwardMessage(bundle: AccountBundle, emailId: string, to: string[], note?: string): Promise<void> {
  const { detail, attachments } = await bundle.imapService.getMailForForward(emailId);
  // A run by hand plans from the index, which does not keep this.
  if (detail.authFailed) throw new Error("Not forwarded: the message failed sender authentication (SPF, DKIM or DMARC).");
  const payload: SendEmailInput = {
    to,
    subject: prefixedSubject(detail.subject, "Fwd:"),
    body: buildForwardText(detail, note ?? ""),
    isHtml: false,
    attachments,
    appendSignature: false,
    // Marks the copy as machine-made, so an autoresponder at the other end stays quiet and a loop through a second
    // forwarding rule is recognisable.
    headers: { "Auto-Submitted": "auto-generated", "X-Forwarded-By": "proton-mail-bridge-client" },
  };
  await bundle.smtpService.sendEmail(payload);
  try {
    await bundle.auditService.record({
      timestamp: new Date().toISOString(),
      tool: "rule_forward",
      status: "success",
      input: { to, subject: detail.subject },
    });
  } catch {
    // bookkeeping only
  }
}

// Whether the label folder already holds this message; unknown counts as no.
async function carriesLabel(bundle: AccountBundle, email: EmailSummary, label: string): Promise<boolean> {
  if (!email.messageId) return false;
  try {
    const folder = label.startsWith("Labels/") ? label : `Labels/${label}`;
    return (await bundle.imapService.findUidsByMessageId(folder, email.messageId)).length > 0;
  } catch {
    return false;
  }
}

// The flag as the server has it now; undefined when it cannot be read.
async function isSeen(bundle: AccountBundle, folder: string, uid: number, uidValidity?: string): Promise<boolean | undefined> {
  try {
    const flags = (await bundle.imapService.snapshotMessages(folder, [uid], uidValidity)).get(uid)?.flags;
    return flags?.includes("\\Seen");
  } catch {
    return undefined;
  }
}

/** Carries out `plan`. With dryRun it only describes. Records handled messages and a log unless it is a dry run. */
export async function executePlan(bundle: AccountBundle, plan: PlannedChange[], options: RunOptions, pending: DeferredChange[] = []): Promise<RunResult> {
  // A message the rules would leave as it is (already read, say) is not a change.
  const actionable = plan.filter((change) => describe(change).length > 0);
  const limited = actionable.slice(0, options.limit);
  const result: RunResult = { dryRun: options.dryRun, messages: limited.length, changed: 0, failed: 0, forwarded: 0, skippedByPolicy: [], results: [] };
  if (!options.dryRun && !options.automatic) assertPlanAllowed(bundle, limited);
  // A run asked for by hand is written to the undo journal before it changes anything; one that runs by itself on new
  // mail is not (it is the rules working as set up, and nobody is waiting for an undoId).
  const journaled = !options.dryRun && !options.automatic && limited.length > 0;
  const entries: JournalItem[] = journaled ? limited.map(({ email }) => ({ emailId: email.id, folder: email.folder, messageId: email.messageId, internalDate: email.internalDate, size: email.size, flagsBefore: email.flags })) : [];
  const journal = journaled ? await bundle.undoJournalService.begin("apply_rules", entries) : undefined;
  const log: RuleLogEntry[] = [];
  const handled: Array<{ ruleId: string; messageId: string }> = [];
  const earlier = new Map(pending.map((entry) => [entry.key, entry]));
  const keep: DeferredChange[] = [];
  const remove: string[] = [];
  const defer = (change: PlannedChange, attempts: number, waiting?: DeferredChange["waiting"]): void => {
    const key = deferKey(change.email);
    keep.push({ key, email: { ...change.email, preview: undefined, indexText: undefined }, ruleIds: change.rules.map((rule) => rule.id), attempts, since: earlier.get(key)?.since ?? new Date().toISOString(), ...(waiting ? { waiting } : {}) });
  };
  // What does not fit in this run is done by a later one.
  if (options.automatic && !options.dryRun) {
    for (const change of actionable.slice(options.limit)) defer(change, earlier.get(deferKey(change.email))?.attempts ?? 0);
  }
  let forwards = 0;
  const skipped = new Set<string>();

  for (const [index, change] of limited.entries()) {
    const email = change.email;
    const record: JournalItem | undefined = journal ? entries[index] : undefined;
    const entry: ChangeResult = {
      id: email.id,
      from: email.from[0]?.address ?? "",
      subject: email.subject,
      rules: change.rules.map((rule) => rule.name),
      actions: describe(change),
    };
    if (options.dryRun) {
      result.results.push(entry);
      continue;
    }
    const did: string[] = [];
    // Set when claiming a forward failed: nothing was sent, so the message must not count as handled (the next run
    // retries it). A claim that succeeded followed by a failed send stays handled: at most once.
    let claimFailed = false;
    // A forward that was claimed and then failed is never sent again, so nothing else of this message is retried either.
    let sendFailed = false;
    let limitReached = false;
    try {
      const { folder, uidValidity, uid } = parseEmailId(email.id);
      for (const forward of change.forwardTo) {
        if (!allowed(bundle, "forward", forward.to)) {
          skipped.add("forward");
          continue;
        }
        // Claimed before sending, under a lock: a second server process on this data directory (some clients start a
        // stdio server twice) must not forward the same message again.
        let claim: Awaited<ReturnType<typeof bundle.rulesService.claimForward>>;
        try {
          const identity = email.messageId || JSON.stringify([folder, uidValidity, uid]);
          claim = await bundle.rulesService.claimForward(forward.ruleId, identity);
        } catch (error) {
          claimFailed = true;
          throw error;
        }
        if (claim === "duplicate") continue;
        if (claim === "limit") {
          skipped.add("forward (daily limit)");
          limitReached = true;
          break;
        }
        try {
          await forwardMessage(bundle, email.id, forward.to, forward.note);
        } catch (error) {
          sendFailed = true;
          throw error;
        }
        did.push(`forwarded to ${forward.to.join(", ")}`);
        if (record) record.irreversible = [...(record.irreversible ?? []), `forwarded to ${forward.to.join(", ")}`];
        forwards += 1;
      }
      // The message stays as it is, so the forward can still be sent later.
      for (const label of limitReached ? [] : change.label) {
        if (!allowed(bundle, "label")) {
          skipped.add("label");
          continue;
        }
        if (await carriesLabel(bundle, email, label)) continue;
        const labelled = await bundle.imapService.updateMessageLabels(email.id, [label], [], uidValidity);
        const missed = [...(labelled.failedLabels ?? []), ...(labelled.notFound ?? [])];
        if (missed.length) throw new Error(`The label ${label} was not added.`);
        did.push(`label ${label}`);
        // Only a label this run really added is taken off again.
        if (record && labelled.added.length > 0 && !email.labels.some((carried) => labelMatchesFolder(carried, label))) record.labelsAdded = [...(record.labelsAdded ?? []), label];
      }
      if (change.markRead && !email.isRead && !limitReached) {
        if (!allowed(bundle, "mark_read")) skipped.add("mark read");
        else {
          // The index may be behind: a message someone else has read since is not ours to mark unread again.
          const readBefore = record ? await isSeen(bundle, folder, uid, uidValidity) : false;
          if (!readBefore) {
            const marked = await bundle.imapService.markEmailRead(email.id, true, uidValidity);
            if (marked?.notApplied?.length) throw new Error("The server did not mark the message read.");
            did.push("marked read");
            if (record && readBefore === false) record.flagsAdded = [...(record.flagsAdded ?? []), "\\Seen"];
          }
        }
      }
      const d = limitReached ? undefined : change.disposition;
      if (d) {
        const lacking = requiredActions([{ ...change, label: [], forwardTo: [], markRead: false }]).find((action) => !allowed(bundle, action));
        if (lacking) skipped.add(lacking);
        else if (d.kind === "archive") {
          const moved = await bundle.imapService.archiveEmail(email.id, uidValidity);
          did.push("archived");
          if (record) record.movedTo = { folder: moved.targetFolder, ...(moved.targetEmailId ? { emailId: moved.targetEmailId } : {}) };
        } else if (d.kind === "move") {
          const moved = await bundle.imapService.moveEmail(email.id, d.target as string, uidValidity);
          if (moved.alreadyInTarget) did.push(`already in ${moved.targetFolder}, left where it is`);
          else {
            did.push(`moved to ${d.target}`);
            if (record) record.movedTo = { folder: moved.targetFolder, ...(moved.targetEmailId ? { emailId: moved.targetEmailId } : {}) };
          }
        } else if (d.kind === "trash") {
          const moved = await bundle.imapService.trashEmail(email.id, uidValidity);
          if (moved.alreadyInTarget) did.push(`already in ${moved.targetFolder}, left where it is`);
          else {
            did.push("moved to Trash");
            if (record) record.movedTo = { folder: moved.targetFolder, ...(moved.targetEmailId ? { emailId: moved.targetEmailId } : {}) };
          }
        } else {
          await bundle.imapService.deleteEmail(email.id, uidValidity);
          did.push("deleted");
          if (record) record.irreversible = [...(record.irreversible ?? []), "deleted for good"];
        }
      }
      if (did.length) result.changed += 1;
      entry.actions = did;
      // A run on new mail keeps what it owes for a later day; one asked for by hand has no later run, so it says so.
      if (limitReached && !options.automatic) {
        result.failed += 1;
        entry.error = "Not done: the daily forward limit is reached.";
      }
    } catch (error) {
      entry.actions = did;
      result.failed += 1;
      entry.error = error instanceof Error ? error.message : String(error);
      logger.warn("A rule could not be applied to a message", "RulesRunner", { id: email.id, error });
    }
    if (record) {
      // What was done before a failure is still recorded as done, so undo can put it back.
      const changedSomething = Boolean(record.movedTo || record.flagsAdded?.length || record.labelsAdded?.length || record.irreversible?.length);
      record.ok = !entry.error || changedSomething;
      if (entry.error) record.error = entry.error;
    }
    result.results.push(entry);
    const attempts = (earlier.get(deferKey(email))?.attempts ?? 0) + (entry.error ? 1 : 0);
    const retry = !sendFailed && Boolean(entry.error) && attempts < MAX_ATTEMPTS;
    const owed = retry || limitReached;
    if (options.automatic && owed) defer(change, attempts, limitReached ? "forward_limit" : undefined);
    else if (options.automatic) remove.push(deferKey(email));
    for (const rule of change.rules) {
      if (options.automatic && email.messageId && !owed && !claimFailed) handled.push({ ruleId: rule.id, messageId: email.messageId });
      if (did.length || entry.error) {
        bundle.eventLog.emit({ type: "rule.acted", refId: rule.id, emailId: email.id, from: entry.from, subject: email.subject, detail: `${rule.name}: ${entry.error ? `failed (${entry.error})` : did.join(", ")}` });
        log.push({
          at: new Date().toISOString(),
          ruleId: rule.id,
          ruleName: rule.name,
          messageId: email.id,
          from: entry.from,
          subject: email.subject.slice(0, 120),
          did,
          ...(entry.error ? { error: entry.error } : {}),
        });
      }
    }
  }
  result.forwarded = forwards;
  result.skippedByPolicy = [...skipped];
  if (journal) {
    // The run has happened: a failure to write its outcome must not turn it into an error.
    try {
      result.undo = summarize(bundle, await bundle.undoJournalService.complete(journal.id, entries));
    } catch (error) {
      logger.error("Could not write the undo outcome", "UndoJournal", { tool: "apply_rules", undoId: journal.id, error });
    }
  }
  if (!options.dryRun) {
    // claimForward already counted the forwards against the day; only the handled messages, the log and what is owed remain.
    try {
      await bundle.rulesService.record(log, handled, 0, Date.now(), { keep, remove });
    } catch (error) {
      result.warning = "The actions were carried out, but the rules log could not be written.";
      logger.error("Could not write the rules log", "RulesRunner", { error });
    }
  }
  return result;
}

export async function normalizeTrashRules(bundle: AccountBundle, rules: MailRule[]): Promise<MailRule[]> {
  const destinations = new Map<string, boolean>();
  for (const { actions: { moveTo } } of rules) {
    if (!moveTo || destinations.has(moveTo)) continue;
    const trash = isTrashPath(moveTo) || await bundle.imapService.isTrashFolder(moveTo);
    if (trash === undefined) throw new Error(`Cannot verify whether ${moveTo} is Trash.`);
    destinations.set(moveTo, trash);
  }
  return rules.map((rule) => {
    const { moveTo, ...actions } = rule.actions;
    return moveTo && destinations.get(moveTo) ? { ...rule, actions: { ...actions, trash: true } } : rule;
  });
}

/** What runs after a sync: the enabled rules that are safe to run by themselves, on the mail that just arrived. */
export async function runRulesOnNewMail(bundle: AccountBundle, emails: EmailSummary[]): Promise<RunResult | undefined> {
  const rules = await normalizeTrashRules(bundle, await bundle.rulesService.enabledRules());
  if (rules.length === 0) return undefined;
  const handled = await bundle.rulesService.handledMap();
  // Mail written to steer an AI is left for a person: no rule acts on it by itself.
  const safe = emails.filter((email) => email.securityLevel === "ok" || email.securityLevel === "caution");
  const pending = await bundle.rulesService.deferredChanges();
  const fresh = new Map(safe.map((email) => [deferKey(email), email]));
  // Forwards over the day's limit wait for the next day instead of being tried again on every sync.
  const full = pending.some((entry) => entry.waiting) && (await bundle.rulesService.forwardsToday()) >= FORWARD_DAILY_LIMIT;
  const retries: PlannedChange[] = [];
  const obsolete: string[] = [];
  for (const entry of pending) {
    if (full && entry.waiting) continue;
    // What the rule still owes is planned without the handled list; a forward already sent is stopped by its claim.
    const [change] = planChanges(rules.filter((rule) => entry.ruleIds.includes(rule.id)), [fresh.get(entry.key) ?? entry.email], Date.now(), { automatic: true, ownAddresses: bundle.ownAddresses });
    if (change && describe(change).length > 0) retries.push(change);
    else obsolete.push(entry.key);
  }
  const owed = new Set(pending.map((entry) => entry.key));
  const plan = [...retries, ...planChanges(rules, safe.filter((email) => !owed.has(deferKey(email))), Date.now(), { automatic: true, handled, ownAddresses: bundle.ownAddresses })];
  if (obsolete.length) await bundle.rulesService.record([], [], 0, Date.now(), { remove: obsolete });
  if (plan.length === 0) return undefined;
  return executePlan(bundle, plan, { automatic: true, dryRun: false, limit: 200 }, pending);
}
