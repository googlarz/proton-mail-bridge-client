import type { AccountBundle } from "../services/account-manager.js";
import type { MailRule, PlannedChange, RuleLogEntry } from "../services/rules-service.js";
import { planChanges } from "../services/rules-service.js";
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
}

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

/** Carries out `plan`. With dryRun it only describes. Records handled messages and a log unless it is a dry run. */
export async function executePlan(bundle: AccountBundle, plan: PlannedChange[], options: RunOptions): Promise<RunResult> {
  // A message the rules would leave as it is (already read, say) is not a change.
  const limited = plan.filter((change) => describe(change).length > 0).slice(0, options.limit);
  const result: RunResult = { dryRun: options.dryRun, messages: limited.length, changed: 0, failed: 0, forwarded: 0, skippedByPolicy: [], results: [] };
  if (!options.dryRun && !options.automatic) assertPlanAllowed(bundle, limited);
  // A run asked for by hand is written to the undo journal before it changes anything; one that runs by itself on new
  // mail is not (it is the rules working as set up, and nobody is waiting for an undoId).
  const journaled = !options.dryRun && !options.automatic && limited.length > 0;
  const entries: JournalItem[] = journaled ? limited.map(({ email }) => ({ emailId: email.id, folder: email.folder, messageId: email.messageId, flagsBefore: email.flags })) : [];
  const journal = journaled ? await bundle.undoJournalService.begin("apply_rules", entries) : undefined;
  const log: RuleLogEntry[] = [];
  const handled: Array<{ ruleId: string; messageId: string }> = [];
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
          continue;
        }
        await forwardMessage(bundle, email.id, forward.to, forward.note);
        did.push(`forwarded to ${forward.to.join(", ")}`);
        if (record) record.irreversible = [...(record.irreversible ?? []), `forwarded to ${forward.to.join(", ")}`];
        forwards += 1;
      }
      for (const label of change.label) {
        if (!allowed(bundle, "label")) {
          skipped.add("label");
          continue;
        }
        const labelled = await bundle.imapService.updateMessageLabels(email.id, [label], [], uidValidity);
        did.push(`label ${label}`);
        // Only a label this run really added is taken off again.
        if (record && labelled.added.length > 0 && !email.labels.some((carried) => labelMatchesFolder(carried, label))) record.labelsAdded = [...(record.labelsAdded ?? []), label];
      }
      if (change.markRead && !email.isRead) {
        if (!allowed(bundle, "mark_read")) skipped.add("mark read");
        else {
          await bundle.imapService.markEmailRead(email.id, true, uidValidity);
          did.push("marked read");
          if (record) record.flagsAdded = [...(record.flagsAdded ?? []), "\\Seen"];
        }
      }
      const d = change.disposition;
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
    } catch (error) {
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
    for (const rule of change.rules) {
      if (options.automatic && email.messageId && !claimFailed) handled.push({ ruleId: rule.id, messageId: email.messageId });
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
  if (!options.dryRun) {
    // claimForward already counted the forwards against the day; only the handled messages and the log remain.
    await bundle.rulesService.record(log, handled, 0);
  }
  if (journal) {
    // The run has happened: a failure to write its outcome must not turn it into an error.
    try {
      result.undo = summarize(bundle, await bundle.undoJournalService.complete(journal.id, entries));
    } catch (error) {
      logger.error("Could not write the undo outcome", "UndoJournal", { tool: "apply_rules", undoId: journal.id, error });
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
  const plan = planChanges(rules, safe, Date.now(), { automatic: true, handled, ownAddresses: bundle.ownAddresses });
  if (plan.length === 0) return undefined;
  return executePlan(bundle, plan, { automatic: true, dryRun: false, limit: 200 });
}
