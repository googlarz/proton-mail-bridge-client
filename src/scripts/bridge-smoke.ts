import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfigFromEnv, createServer } from "../index.js";
import { withAudit } from "../tools/audit.js";
import { ensureEmailActionAllowed, ensureOutboundRecipientsAllowed } from "../utils/runtime-policy.js";
import { isInsideServerState } from "../utils/server-state-paths.js";
import { isValidEmail } from "../utils/helpers.js";
import type { EmailAddress, EmailDetail, ProtonMailConfig, SendEmailInput, ThreadDetail } from "../types/index.js";

function uniqueAddresses(addresses: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const address of addresses) {
    const normalized = address.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(address.trim());
  }

  return result;
}

function addressValues(addresses: EmailAddress[]): string[] {
  return uniqueAddresses(
    addresses
      .map((value) => value.address?.trim())
      .filter((value): value is string => Boolean(value)),
  );
}

function formatAddressList(addresses: EmailAddress[]): string {
  return addresses
    .map((value) => {
      if (value.name && value.address) {
        return `${value.name} <${value.address}>`;
      }
      return value.address || value.name || "";
    })
    .filter(Boolean)
    .join(", ");
}

function quotePlainText(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function prefixedSubject(subject: string, prefix: "Re:" | "Fwd:"): string {
  const trimmed = subject.trim();
  if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
    return trimmed;
  }
  return `${prefix} ${trimmed}`;
}

function buildReplyText(detail: EmailDetail, body: string): string {
  const originalText = detail.text || detail.preview || "";
  const fromText = formatAddressList(detail.from);
  const dateText = detail.date || detail.internalDate || "an unknown date";

  return [
    body.trim(),
    "",
    `On ${dateText}, ${fromText || "the sender"} wrote:`,
    quotePlainText(originalText),
  ].join("\n");
}

function buildForwardText(detail: EmailDetail, body: string): string {
  const originalText = detail.text || detail.preview || "";

  return [
    body.trim(),
    "",
    "---------- Forwarded message ---------",
    `From: ${formatAddressList(detail.from)}`,
    `Date: ${detail.date || detail.internalDate || ""}`,
    `Subject: ${detail.subject}`,
    `To: ${formatAddressList(detail.to)}`,
    detail.cc.length > 0 ? `Cc: ${formatAddressList(detail.cc)}` : "",
    "",
    originalText,
  ]
    .filter((line, index, array) => line !== "" || (index > 0 && array[index - 1] !== ""))
    .join("\n");
}

function getReplyRecipients(
  detail: EmailDetail,
  ownerEmail: string,
  replyAll: boolean,
): { to: string[]; cc: string[] } {
  const owner = ownerEmail.trim().toLowerCase();
  const primary = addressValues(detail.replyTo).length > 0 ? detail.replyTo : detail.from;
  const to = uniqueAddresses(
    addressValues(primary).filter((address) => address.trim().toLowerCase() !== owner),
  );

  if (!replyAll) {
    return { to, cc: [] };
  }

  const ccPool = uniqueAddresses([...addressValues(detail.to), ...addressValues(detail.cc)]).filter(
    (address) => {
      const normalized = address.trim().toLowerCase();
      return normalized !== owner && !to.some((recipient) => recipient.trim().toLowerCase() === normalized);
    },
  );

  return { to, cc: ccPool };
}

function pickReplyTargetFromThread(
  thread: ThreadDetail,
  ownerEmail: string,
  preferLatestInbound: boolean,
) {
  const messages = [...thread.messages];
  const owner = ownerEmail.trim().toLowerCase();

  if (preferLatestInbound) {
    const inbound = [...messages]
      .reverse()
      .find(
        (message) =>
          !message.from.some((address) => address.address?.trim().toLowerCase() === owner),
      );
    if (inbound) {
      return inbound;
    }
  }

  return messages[messages.length - 1];
}

async function main(): Promise<void> {
  const config = buildConfigFromEnv();
  const scratch = await mkdtemp(join(tmpdir(), "bridge-smoke-"));
  try {
    if (isInsideServerState(scratch, config)) throw new Error("Choose a temporary directory outside server state for the smoke test.");
    config.runtime.allowFileDownloadDir = scratch;
    await runSmoke(config, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function runSmoke(config: ProtonMailConfig, scratch: string): Promise<void> {
  const selfTo = process.env.PROTONMAIL_SMOKE_SELF_TO || config.smtp.username;
  const forwardTo = process.env.PROTONMAIL_SMOKE_FORWARD_TO || selfTo;
  // Runtime policy (PROTONMAIL_READ_ONLY / PROTONMAIL_ALLOW_SEND) always wins over the
  // smoke-test flag — a read-only or send-disabled config must never send mail or sync
  // remote drafts, even if PROTONMAIL_SMOKE_ALLOW_MUTATIONS=true was also set.
  const allowMutations =
    process.env.PROTONMAIL_SMOKE_ALLOW_MUTATIONS === "true" &&
    !config.runtime.readOnly &&
    config.runtime.allowSend &&
    config.runtime.allowRemoteDraftSync;
  const mutationEmailId = process.env.PROTONMAIL_SMOKE_MUTATION_EMAIL_ID;
  if (allowMutations) {
    const mailbox = process.env.PROTONMAIL_SMOKE_TEST_MAILBOX?.trim().toLowerCase();
    if (!mailbox || mailbox !== config.smtp.username.toLowerCase() || mailbox !== config.imap.username.toLowerCase()) {
      throw new Error("Set PROTONMAIL_SMOKE_TEST_MAILBOX to the dedicated test mailbox used for both IMAP and SMTP.");
    }
    if (config.runtime.approval !== "off" || config.runtime.confirmDestructive) {
      throw new Error("Mutation smoke cannot request human approval or confirmation.");
    }
    if (![selfTo, forwardTo].every(isValidEmail)) throw new Error("Each smoke recipient must be a single email address.");
    ensureOutboundRecipientsAllowed(config.runtime, mailbox, [selfTo, forwardTo]);
    for (const action of ["star", "unstar"] as const) ensureEmailActionAllowed(config.runtime, action);
    if (mutationEmailId) {
      for (const action of ["archive", "trash", "restore"] as const) ensureEmailActionAllowed(config.runtime, action);
    }
  }

  const { smtpService, imapService, draftStore, localIndexService, auditService } = createServer(config, {
    startBackgroundSync: false,
  });
  const send = (input: SendEmailInput) => {
    const recipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])];
    ensureOutboundRecipientsAllowed(config.runtime, config.smtp.username, recipients);
    return withAudit(auditService, "smoke_send", { recipients }, () => smtpService.sendEmail(input));
  };
  const localDrafts = new Set<string>();
  const remoteDraftIds = new Set<string>();
  const unique = new Date().toISOString().replace(/[:.]/g, "-");

  try {
    await Promise.all([smtpService.verifyConnection(), imapService.ping()]);
    const recentInbox = await imapService.getEmails({ folder: "INBOX", limit: 20, offset: 0 });
    const replyTargetSummary = recentInbox.emails.find((email) =>
      !addressValues(email.from).some(
        (address) => address.trim().toLowerCase() === config.smtp.username.trim().toLowerCase(),
      ),
    );

    if (!replyTargetSummary) {
      throw new Error("Unable to find a recent inbound email for reply draft coverage");
    }

    const snapshot = await imapService.collectEmailsForIndex({
      folder: "INBOX",
      limitPerFolder: 100,
      includeAttachmentText: true,
    });
    const indexStatus = await localIndexService.recordSnapshot({
      folders: snapshot.folders,
      emails: snapshot.emails,
      syncedAt: snapshot.syncedAt,
      folderStats: snapshot.folderStats,
    });
    const incrementalSnapshot = await imapService.collectEmailsForIndex({
      folder: "INBOX",
      limitPerFolder: 100,
      includeAttachmentText: true,
      checkpoints: await localIndexService.getSyncCheckpointMap(),
    });
    const incrementalIndexStatus = await localIndexService.recordSnapshot({
      folders: incrementalSnapshot.folders,
      emails: incrementalSnapshot.emails,
      syncedAt: incrementalSnapshot.syncedAt,
      folderStats: incrementalSnapshot.folderStats,
    });
    const incrementalStrategies = incrementalSnapshot.folderStats.map((folder) => folder.strategy);
    if (
      incrementalStrategies.some(
        (strategy) => strategy !== "incremental" && strategy !== "incremental_window",
      )
    ) {
      throw new Error(
        `Expected incremental second-pass sync strategies, received: ${incrementalStrategies.join(", ")}`,
      );
    }

    const indexIntegrity = await localIndexService.runIntegrityCheck();
    if (!indexIntegrity.ok) {
      throw new Error(`SQLite integrity check failed: ${indexIntegrity.integrity}`);
    }

    const inboxDigest = await localIndexService.getInboxDigest({
      limit: 5,
      minAgeHours: 24,
    });
    const followUpCandidates = await localIndexService.getFollowUpCandidates({
      limit: 5,
      minAgeHours: 24,
      pendingOn: "any",
    });
    const idleProbe = await imapService.waitForMailboxChanges({
      folder: "INBOX",
      timeoutMs: 3_000,
    });
    const attachmentTextHits = incrementalSnapshot.emails.filter((email) =>
      Boolean(email.attachmentText?.trim()),
    ).length;

    const actionableThreads = await localIndexService.getActionableThreads({
      limit: 100,
      unreadOnly: false,
    });
    const replyActionableThread = actionableThreads.threads.find((thread) =>
      thread.messageIds.includes(replyTargetSummary.id),
    );
    const indexedThreads = await localIndexService.getThreads({ limit: 250 });
    const replyThreadSummary = replyActionableThread ??
      indexedThreads.threads.find((thread) => thread.messageIds.includes(replyTargetSummary.id));
    if (!replyThreadSummary) {
      throw new Error("Unable to resolve indexed thread coverage for the reply target");
    }

    const replyThread = await localIndexService.getThreadById(replyThreadSummary.id);
    const replyTargetMessage = pickReplyTargetFromThread(replyThread, config.smtp.username, true);
    if (!replyTargetMessage?.primaryEmailId) {
      throw new Error("Actionable thread reply target did not produce a primaryEmailId");
    }

    const replyTarget = await imapService.getEmailById(replyTargetMessage.primaryEmailId);
    const replyRecipients = getReplyRecipients(replyTarget, config.smtp.username, false);
    if (replyRecipients.to.length === 0) {
      throw new Error("Reply draft target did not produce a recipient");
    }

    const replyDraft = await draftStore.createDraft({
      mode: "reply",
      to: replyRecipients.to,
      cc: replyRecipients.cc,
      subject: prefixedSubject(replyTarget.subject, "Re:"),
      body: buildReplyText(replyTarget, "Reply smoke check."),
      isHtml: false,
      inReplyTo: replyTarget.messageId,
      references: replyTarget.messageId ? [replyTarget.messageId] : undefined,
      sourceEmailId: replyTarget.id,
      sourceMessageId: replyTarget.messageId,
      notes: "Created by bridge smoke test",
    });

    localDrafts.add(replyDraft.id);
    const updatedReplyDraft = await draftStore.updateDraft(replyDraft.id, {
      notes: "Updated by bridge smoke test",
    });
    const replyRaw = await smtpService.buildRawMessage({
      to: updatedReplyDraft.to,
      cc: updatedReplyDraft.cc,
      bcc: updatedReplyDraft.bcc,
      subject: updatedReplyDraft.subject,
      body: updatedReplyDraft.body,
      isHtml: updatedReplyDraft.isHtml,
      priority: updatedReplyDraft.priority,
      replyTo: updatedReplyDraft.replyTo,
      inReplyTo: updatedReplyDraft.inReplyTo,
      references: updatedReplyDraft.references,
      messageId: updatedReplyDraft.draftMessageId,
      attachments: updatedReplyDraft.attachments,
    });
    let replyRemoteDraft: Awaited<ReturnType<typeof imapService.upsertRemoteDraft>> | undefined;
    let syncedReplyDraft = updatedReplyDraft;
    if (allowMutations) {
      replyRemoteDraft = await imapService.upsertRemoteDraft({
        raw: replyRaw,
        messageId: updatedReplyDraft.draftMessageId,
      });
      if (replyRemoteDraft.emailId) remoteDraftIds.add(replyRemoteDraft.emailId);
      syncedReplyDraft = await draftStore.markRemoteSynced(updatedReplyDraft.id, replyRemoteDraft);
    }

    const composeDraft = await draftStore.createDraft({
      mode: "compose",
      to: [selfTo],
      subject: `ProtonMail MCP draft smoke ${unique}`,
      body: `Compose draft smoke at ${new Date().toISOString()}.`,
      isHtml: false,
      notes: "Sendable compose draft for smoke coverage",
    });
    localDrafts.add(composeDraft.id);
    const composeRaw = await smtpService.buildRawMessage({
      to: composeDraft.to,
      cc: composeDraft.cc,
      bcc: composeDraft.bcc,
      subject: composeDraft.subject,
      body: composeDraft.body,
      isHtml: composeDraft.isHtml,
      priority: composeDraft.priority,
      replyTo: composeDraft.replyTo,
      inReplyTo: composeDraft.inReplyTo,
      references: composeDraft.references,
      messageId: composeDraft.draftMessageId,
      attachments: composeDraft.attachments,
    });
    let composeRemoteDraft: Awaited<ReturnType<typeof imapService.upsertRemoteDraft>> | undefined;
    let syncedComposeDraft = composeDraft;
    let composeSend: Awaited<ReturnType<typeof smtpService.sendEmail>> | undefined;
    let sentComposeDraft = composeDraft;
    let forwardSend: Awaited<ReturnType<typeof smtpService.sendEmail>> | undefined;
    let starredThenUnstarred = 0;

    if (allowMutations) {
      composeRemoteDraft = await imapService.upsertRemoteDraft({
        raw: composeRaw,
        messageId: composeDraft.draftMessageId,
      });
      if (composeRemoteDraft.emailId) remoteDraftIds.add(composeRemoteDraft.emailId);
      syncedComposeDraft = await draftStore.markRemoteSynced(composeDraft.id, composeRemoteDraft);

      composeSend = await send({
        to: syncedComposeDraft.to,
        cc: syncedComposeDraft.cc,
        bcc: syncedComposeDraft.bcc,
        subject: syncedComposeDraft.subject,
        body: syncedComposeDraft.body,
        isHtml: syncedComposeDraft.isHtml,
        inReplyTo: syncedComposeDraft.inReplyTo,
        references: syncedComposeDraft.references,
        attachments: syncedComposeDraft.attachments,
      });

      sentComposeDraft = await draftStore.markSent(syncedComposeDraft.id, {
        messageId: composeSend.messageId,
        accepted: composeSend.accepted,
        rejected: composeSend.rejected,
        response: composeSend.response,
      });
      if (sentComposeDraft.remoteDraft?.emailId) {
        await imapService.deleteRemoteDraft(sentComposeDraft.remoteDraft.emailId);
        remoteDraftIds.delete(sentComposeDraft.remoteDraft.emailId);
        sentComposeDraft = await draftStore.clearRemoteSync(sentComposeDraft.id);
      }

      forwardSend = await send({
        to: [forwardTo],
        subject: prefixedSubject(replyTarget.subject, "Fwd:"),
        body: buildForwardText(replyTarget, "Forward smoke check."),
        isHtml: false,
      });

      for (const emailId of new Set(replyThread.messages.map((message) => message.primaryEmailId))) {
        if ((await imapService.getEmailById(emailId)).isStarred) continue;
        try {
          await imapService.starEmail(emailId, true);
          if (!(await imapService.getEmailById(emailId)).isStarred) throw new Error("Smoke star did not apply.");
          starredThenUnstarred += 1;
        } finally {
          await imapService.starEmail(emailId, false);
          assert.equal((await imapService.getEmailById(emailId)).isStarred, false, "Smoke star was not restored.");
        }
      }

      if (syncedReplyDraft.remoteDraft?.emailId) {
        await imapService.deleteRemoteDraft(syncedReplyDraft.remoteDraft.emailId);
        remoteDraftIds.delete(syncedReplyDraft.remoteDraft.emailId);
        await draftStore.clearRemoteSync(syncedReplyDraft.id);
      }
    }

    const attachmentSample = await imapService.searchEmails({ hasAttachment: true, limit: 10 });
    let attachmentBatch:
      | {
          emailId: string;
          savedCount: number;
        }
      | undefined;

    if (attachmentSample.emails.length > 0) {
      const savedAttachments = await imapService.saveAttachments({
        emailId: attachmentSample.emails[0].id,
        outputPath: scratch,
        includeInline: true,
      });
      attachmentBatch = {
        emailId: savedAttachments.emailId,
        savedCount: savedAttachments.saved.length,
      };
    }

    const deletedReplyDraft = await draftStore.deleteDraft(syncedReplyDraft.id);
    localDrafts.delete(syncedReplyDraft.id);
    const deletedComposeDraft = await draftStore.deleteDraft(sentComposeDraft.id);
    localDrafts.delete(sentComposeDraft.id);
    const remoteDrafts = await imapService.listRemoteDrafts(10, 0);

    let archiveResult:
      | Awaited<ReturnType<typeof imapService.archiveEmail>>
      | undefined;
    let restoreAfterArchive:
      | Awaited<ReturnType<typeof imapService.restoreEmail>>
      | undefined;
    let trashResult:
      | Awaited<ReturnType<typeof imapService.trashEmail>>
      | undefined;
    let restoreAfterTrash:
      | Awaited<ReturnType<typeof imapService.restoreEmail>>
      | undefined;

    if (allowMutations && mutationEmailId) {
      const original = await imapService.getEmailById(mutationEmailId);
      const restore = async (move: Awaited<ReturnType<typeof imapService.moveEmail>>) => {
        if (!move.targetEmailId) throw new Error("Move did not return a targetEmailId");
        let restored;
        try {
          const moved = await imapService.getEmailById(move.targetEmailId);
          assert.equal(moved.folder, move.targetFolder, "Smoke move reached the wrong folder.");
        } finally {
          restored = await imapService.restoreEmail(move.targetEmailId, original.folder);
          assert.ok(restored.targetEmailId, "Restore did not return a targetEmailId");
          let detail = await imapService.getEmailById(restored.targetEmailId);
          if (detail.isStarred !== original.isStarred) {
            await imapService.starEmail(restored.targetEmailId, original.isStarred);
            detail = await imapService.getEmailById(restored.targetEmailId);
          }
          assert.equal(detail.folder, original.folder, "Smoke move did not restore the original folder.");
          assert.equal(detail.isStarred, original.isStarred, "Smoke move did not restore the original star.");
        }
        return { ...restored, targetEmailId: restored.targetEmailId };
      };
      archiveResult = await imapService.archiveEmail(mutationEmailId);
      const restored = await restore(archiveResult);
      restoreAfterArchive = restored;
      trashResult = await imapService.trashEmail(restored.targetEmailId);
      restoreAfterTrash = await restore(trashResult);
    }

    console.log(
      JSON.stringify(
        {
          checkedAt: new Date().toISOString(),
          index: {
            firstSyncAt: indexStatus.updatedAt,
            updatedAt: incrementalIndexStatus.updatedAt,
            storedMessageCount: incrementalIndexStatus.storedMessageCount,
            dedupedMessageCount: incrementalIndexStatus.dedupedMessageCount,
            threadCount: incrementalIndexStatus.threadCount,
            actionableThreadCount: actionableThreads.total,
          },
          sync: {
            firstPass: snapshot.folderStats,
            secondPass: incrementalSnapshot.folderStats,
            attachmentTextHits,
          },
          diagnostics: {
            integrity: indexIntegrity,
            idleProbe,
            digest: {
              counts:
                typeof inboxDigest.counts === "object" && inboxDigest.counts
                  ? inboxDigest.counts
                  : {},
              topThreadCount: Array.isArray(inboxDigest.topThreads) ? inboxDigest.topThreads.length : 0,
              staleAwaitingYouCount: Array.isArray(inboxDigest.staleAwaitingYou)
                ? inboxDigest.staleAwaitingYou.length
                : 0,
            },
            followUps: {
              total:
                typeof followUpCandidates.total === "number" ? followUpCandidates.total : 0,
              returned: Array.isArray(followUpCandidates.threads)
                ? followUpCandidates.threads.length
                : 0,
            },
          },
          actionableThread: {
            matchedActionableThread: Boolean(replyActionableThread),
            threadId: replyThread.id,
            pendingOn: replyActionableThread?.pendingOn ?? "unknown",
            score: replyActionableThread?.score ?? null,
            latestEmailId: replyActionableThread?.latestEmailId ?? null,
          },
          replyDraft: {
            threadId: replyThread.id,
            targetEmailId: replyTarget.id,
            createdDraftId: replyDraft.id,
            remoteDraftEmailId: replyRemoteDraft?.emailId ?? null,
            deletedDraft: deletedReplyDraft.removed,
          },
          composeDraft: {
            createdDraftId: composeDraft.id,
            remoteDraftEmailId: composeRemoteDraft?.emailId ?? null,
            sentMessageId: composeSend?.messageId ?? null,
            deletedDraft: deletedComposeDraft.removed,
          },
          forward: allowMutations
            ? {
                to: forwardTo,
                sourceEmailId: replyTarget.id,
                messageId: forwardSend?.messageId ?? null,
              }
            : { skipped: true, reason: "mutations disabled" },
          threadActions: {
            threadId: replyThread.id,
            starredThenUnstarred,
          },
          remoteDrafts: {
            listed: remoteDrafts.emails.length,
          },
          attachments: attachmentBatch || { skipped: true },
          sendAndRemoteSync: allowMutations
            ? { performed: true }
            : { skipped: true, reason: "mutations disabled (requires PROTONMAIL_SMOKE_ALLOW_MUTATIONS=true, PROTONMAIL_READ_ONLY=false, PROTONMAIL_ALLOW_SEND=true, PROTONMAIL_ALLOW_REMOTE_DRAFT_SYNC=true)" },
          mutations: allowMutations && mutationEmailId
            ? {
                archiveTarget: archiveResult?.targetEmailId,
                restoreAfterArchive: restoreAfterArchive?.targetEmailId,
                trashTarget: trashResult?.targetEmailId,
                restoreAfterTrash: restoreAfterTrash?.targetEmailId,
              }
            : allowMutations
              ? {
                  skipped: true,
                  reason: "PROTONMAIL_SMOKE_MUTATION_EMAIL_ID not set",
                }
            : {
                skipped: true,
              },
        },
        null,
        2,
      ),
    );
  } finally {
    await Promise.allSettled([
      ...[...remoteDraftIds].map((id) => imapService.deleteRemoteDraft(id)),
      ...[...localDrafts].map((id) => draftStore.deleteDraft(id)),
    ]);
    await Promise.allSettled([imapService.disconnect(), smtpService.close()]);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
