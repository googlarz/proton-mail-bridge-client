import { createHash } from "node:crypto";
import { dirname, join, resolve as pathResolve, sep as pathSep } from "node:path";
import { writeAttachmentToDownloadDir } from "./drafts-support.js";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { attachmentSource } from "./resources.js";
import { createTextResult } from "./results.js";
import { normalizeBoolean, sanitizeFileName, isPathInside, splitAccountPrefix, withAccountPrefix } from "../utils/helpers.js";
import { maybeRefreshLocalIndex } from "./index-refresh.js";
import { attachFolderHelp } from "../utils/attachment-files.js";
import { assessFile, assessSavedFile, assessStored, type FileInfo } from "../utils/payload-scan.js";
import type { SecurityAssessment } from "../utils/mail-security.js";
import { requireString, optionalString } from "./args.js";
import { withAudit } from "./audit.js";
import type { ToolContext } from "./context.js";
import type { ToolResult } from "./results.js";
import type { AttachmentContentResult } from "../types/index.js";
// The attachment tools: list, read as data or text, and save to the download directory.

export async function handleAttachmentTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const writes = name === "save_attachment" || name === "save_attachments" || (name === "get_attachment_content" && Boolean(optionalString(args, "saveTo")));
  // Without a download folder the call is refused before any mail is looked up.
  if (!writes || !ctx.config.runtime.allowFileDownloadDir?.trim()) return attachmentTool(name, args, ctx);
  // Writing a file to this computer is on the record, what was asked and what was written.
  const owner = typeof args.emailId === "string" ? ctx.resolveAccountForEmailId(args.emailId).bundle : ctx.primaryBundle;
  let result: ToolResult | undefined;
  await withAudit(owner.auditService, name, args, async () => {
    result = await attachmentTool(name, args, ctx);
    return result.structuredContent;
  });
  return result as ToolResult;
}

async function attachmentTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const { config, resolveAccountForEmailId, prefixedIdFor } = ctx;
  // Bytes handed to the model or written for it are assessed like a message: a finding marks the session and is said.
  const flagged = (emailId: string, risk: SecurityAssessment | undefined): { risk?: SecurityAssessment } => {
    if (!risk) return {};
    ctx.taint.mark(emailId, risk);
    return { risk };
  };
  const limits: FileInfo = { pdfMaxMb: config.runtime.pdfMaxMb, pdfMaxPages: config.runtime.pdfMaxPages };
  const requireDownloadDir = () => {
    const dir = config.runtime.allowFileDownloadDir?.trim();
    if (!dir) throw new McpError(ErrorCode.InvalidParams, attachFolderHelp(config.runtime.driveFolder, "PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR"));
    return dir;
  };
  switch (name) {
    case "list_attachments":
    {
      const rawEmailId = requireString(args, "emailId");
      const { bundle, rest: emailId } = resolveAccountForEmailId(rawEmailId);
      const attachmentList = await bundle.imapService.listAttachments(emailId);
      const includeInline = normalizeBoolean(args.includeInline, true);
      const filenameContains = optionalString(args, "filenameContains");
      const contentType = optionalString(args, "contentType");
      const filtered = attachmentList.attachments.filter((attachment) => {
        if (!includeInline && attachment.isInline) {
          return false;
        }
        if (
          filenameContains &&
          !(attachment.filename || "").toLowerCase().includes(filenameContains.toLowerCase())
        ) {
          return false;
        }
        if (
          contentType &&
          (attachment.contentType || "").toLowerCase() !== contentType.toLowerCase()
        ) {
          return false;
        }
        return true;
      });
      const result = {
        emailId: prefixedIdFor(bundle, attachmentList.emailId),
        attachments: filtered,
      };
      return createTextResult(
        result,
        false,
        result.attachments.map((attachment) => attachmentSource(result.emailId, attachment)),
      );
    }

    case "get_attachment_content":
    {
      const rawEmailId = requireString(args, "emailId");
      const { bundle, rest: emailId } = resolveAccountForEmailId(rawEmailId);
      const saveTo = optionalString(args, "saveTo");
      if (saveTo) {
        // A save writes to disk: it needs the download directory, and the inline-size limit (which bounds
        // what is returned in the reply) does not apply. Checked before the attachment is fetched.
        const downloadDir = requireDownloadDir();
        const saving = await bundle.imapService.getAttachmentContent(emailId, requireString(args, "attachmentId"), { forSave: true });
        const buf = Buffer.from(saving.base64 ?? "", "base64");
        // A folder is not a choice of file name: nothing already there is replaced. A named file may be.
        const intoFolder = /[\\/]$/.test(saveTo);
        const target = intoFolder ? saveTo + sanitizeFileName(saving.attachment?.filename, "attachment") : saveTo;
        const savedPath = await writeAttachmentToDownloadDir(downloadDir, target, buf, config, intoFolder);
        const { risk, scanNote } = await assessStored(buf, { ...limits, contentType: saving.attachment?.contentType, filename: saving.attachment?.filename });
        return createTextResult({ saved: true, path: pathResolve(savedPath), bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex"), filename: saving.attachment?.filename, ...(scanNote ? { scanNote } : {}), ...flagged(prefixedIdFor(bundle, emailId), risk) });
      }
      const result = await bundle.imapService.getAttachmentContent(
        emailId,
        requireString(args, "attachmentId"),
        normalizeBoolean(args.includeBase64, false) || normalizeBoolean(args.asImage, false),
      );
      result.emailId = prefixedIdFor(bundle, result.emailId);
      if (result.base64) {
        const MAX_INLINE_BYTES = (config.runtime.maxInlineBytes ?? 40) * 1024;
        const decodedSize = Buffer.byteLength(result.base64, "base64");
        if (decodedSize > MAX_INLINE_BYTES) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Attachment is ~${Math.round(decodedSize / 1024)}KB decoded. Inline limit is ${config.runtime.maxInlineBytes ?? 40}KB. Set PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR and pass saveTo to write to disk instead, or increase the limit with PROTONMAIL_MAX_INLINE_KB.`,
          );
        }
      }
      const imageType = String(result.attachment?.contentType ?? "").toLowerCase();
      const asImage = normalizeBoolean(args.asImage, false) && Boolean(result.base64) && /^image\/(png|jpeg|gif|webp)$/.test(imageType);
      const risk = result.base64
        ? await assessFile(Buffer.from(result.base64, "base64"), { ...limits, contentType: imageType, filename: result.attachment?.filename, modelSeesImage: asImage })
        : undefined;
      const noted = { ...result, ...flagged(result.emailId, risk) };
      if (asImage && noted.base64) {
        const { base64, ...metadata } = noted;
        const text = createTextResult({ ...metadata, returnedAs: "image" }, false, [attachmentSource(result.emailId, result.attachment)]);
        text.content.push({ type: "image", data: base64, mimeType: imageType });
        return text;
      }
      return createTextResult(noted, false, [attachmentSource(result.emailId, result.attachment)]);
    }

    case "get_attachment_text": {
      const rawEmailId = requireString(args, "emailId");
      const { bundle, rest: emailId } = resolveAccountForEmailId(rawEmailId);
      const result = await bundle.imapService.getAttachmentText(
        emailId,
        requireString(args, "attachmentId"),
      );
      result.emailId = prefixedIdFor(bundle, result.emailId);
      return createTextResult(result, false, [attachmentSource(result.emailId, result.attachment)]);
    }

    case "save_attachment":
    {
      const allowDir = requireDownloadDir();
      const rawEmailId = requireString(args, "emailId");
      const { bundle, rest: emailId } = resolveAccountForEmailId(rawEmailId);
      const saveTo = optionalString(args, "saveTo");
      const outputPath = optionalString(args, "outputPath");
      let resolvedPath = outputPath;
      if (saveTo) {
        const absDir = pathResolve(allowDir);
        const absTarget = pathResolve(join(absDir, saveTo));
        // See the identical fix/comment in get_attachment_content above —
        // hardcoded "/" never matched a real subdirectory path on win32.
        if (!isPathInside(absDir, absTarget, pathSep)) {
          throw new McpError(ErrorCode.InvalidParams, "saveTo path escapes the allowed directory.");
        }
        // pathResolve drops a trailing slash; keep it so the service saves into the folder under the file's own name.
        resolvedPath = /[\\/]$/.test(saveTo) ? absTarget + pathSep : absTarget;
      }
      const result = await bundle.imapService.saveAttachment(
        emailId,
        requireString(args, "attachmentId"),
        resolvedPath,
      );
      result.emailId = prefixedIdFor(bundle, result.emailId);
      const { risk, scanNote } = result.outputPath ? await assessSavedFile(result.outputPath, { ...limits, contentType: result.attachment?.contentType }) : {};
      return createTextResult({ ...result, ...(scanNote ? { scanNote } : {}), ...flagged(result.emailId, risk) }, false, [attachmentSource(result.emailId, result.attachment)]);
    }

    case "save_attachments":
    {
      requireDownloadDir();
      const rawThreadId = optionalString(args, "threadId");
      const rawEmailIds = Array.isArray(args.emailIds) ? args.emailIds.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim()) : [];
      if (rawThreadId || rawEmailIds.length > 0) {
        if ((rawThreadId ? 1 : 0) + (rawEmailIds.length > 0 ? 1 : 0) + (optionalString(args, "emailId") ? 1 : 0) !== 1) {
          throw new McpError(ErrorCode.InvalidParams, "Pass exactly one of emailId, emailIds or threadId.");
        }
        return await saveAttachmentsOfSeveral(args, ctx, rawThreadId, rawEmailIds);
      }
      const rawEmailId = requireString(args, "emailId");
      const { bundle, rest: emailId } = resolveAccountForEmailId(rawEmailId);
      const result = await bundle.imapService.saveAttachments({
        emailId,
        outputPath: optionalString(args, "outputPath"),
        includeInline: normalizeBoolean(args.includeInline, false),
        filenameContains: optionalString(args, "filenameContains"),
        contentType: optionalString(args, "contentType"),
      });
      result.emailId = prefixedIdFor(bundle, result.emailId);
      const risk = await assessSaved(result.saved, ctx, result.emailId);
      return createTextResult(
        risk ? { ...result, risk } : result,
        false,
        result.saved.map((entry) => attachmentSource(result.emailId, entry.attachment)),
      );
    }

    default:
      throw new Error(`handleAttachmentTool: unexpected tool ${name}`);
  }
}

// The first finding among the files a save wrote; the session is marked with the message that file came from. A file
// that could not be checked gets a `scanNote` on its entry.
async function assessSaved(saved: AttachmentContentResult[], ctx: ToolContext, emailId?: string): Promise<SecurityAssessment | undefined> {
  const limits: FileInfo = { pdfMaxMb: ctx.config.runtime.pdfMaxMb, pdfMaxPages: ctx.config.runtime.pdfMaxPages };
  for (const entry of saved) {
    const { risk, scanNote } = entry.outputPath ? await assessSavedFile(entry.outputPath, { ...limits, contentType: entry.attachment?.contentType }) : {};
    if (scanNote) entry.scanNote = scanNote;
    if (risk) {
      ctx.taint.mark(emailId ?? entry.emailId, risk);
      return risk;
    }
  }
  return undefined;
}

// The most messages one save_attachments call takes (a thread, or a list of emailIds).
const MAX_SAVE_MESSAGES = 50;

// save_attachments for a whole thread or a list of messages: every attachment flat into one folder, named
// <yyyy-mm-dd>_<sender>_<file>, no existing file replaced, same download-directory guards as a single save.
async function saveAttachmentsOfSeveral(args: Record<string, unknown>, ctx: ToolContext, threadId: string | undefined, emailIds: string[]): Promise<ToolResult> {
  const { accountManager, resolveAccountForEmailId, prefixedIdFor } = ctx;
  let targets: Array<{ rawId: string }>;
  let folderName: string;
  if (threadId) {
    const { accountSlug, rest } = splitAccountPrefix(threadId, accountManager.additionalSlugs());
    const bundle = accountManager.bySlugOrPrimary(accountSlug);
    await maybeRefreshLocalIndex(bundle.imapService, bundle.localIndexService, { folder: "INBOX", limitPerFolder: 100 });
    const thread = await bundle.localIndexService.getThreadById(rest);
    // Oldest first, so the earlier message keeps a plain name when two attachments are called the same.
    const withFiles = thread.messages
      .filter((message) => message.hasAttachments)
      .sort((left, right) => Date.parse(left.date ?? left.internalDate ?? "") - Date.parse(right.date ?? right.internalDate ?? "") || 0);
    targets = withFiles.map((message) => ({ rawId: accountSlug ? withAccountPrefix(accountSlug, message.primaryEmailId) : message.primaryEmailId }));
    folderName = `thread-${rest}`;
  } else {
    targets = [...new Set(emailIds)].map((rawId) => ({ rawId }));
    folderName = `emails-${createHash("sha256").update(targets.map((target) => target.rawId).join("\n")).digest("hex").slice(0, 12)}`;
  }
  if (targets.length > MAX_SAVE_MESSAGES) {
    throw new McpError(ErrorCode.InvalidParams, `${targets.length} messages have attachments; at most ${MAX_SAVE_MESSAGES} are saved in one call. Save them in smaller groups with emailIds.`);
  }
  const outputPath = optionalString(args, "outputPath");
  const saved: AttachmentContentResult[] = [];
  const failed: Array<{ emailId: string; id?: string; filename?: string; error: string }> = [];
  let skipped = 0;
  let firstError: unknown;
  for (const target of targets) {
    const { bundle, rest } = resolveAccountForEmailId(target.rawId);
    const prefixedId = prefixedIdFor(bundle, rest);
    try {
      const one = await bundle.imapService.saveAttachments({
        emailId: rest,
        outputPath,
        includeInline: normalizeBoolean(args.includeInline, false),
        filenameContains: optionalString(args, "filenameContains"),
        contentType: optionalString(args, "contentType"),
        datedNames: { defaultName: folderName },
      });
      for (const entry of one.saved) saved.push({ ...entry, emailId: prefixedId });
      for (const entry of one.failed) failed.push({ emailId: prefixedId, ...entry });
      skipped += one.skipped;
    } catch (error) {
      firstError ??= error;
      failed.push({ emailId: prefixedId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (saved.length === 0 && failed.length > 0) throw firstError;
  const first = saved[0]?.outputPath;
  const risk = await assessSaved(saved, ctx);
  return createTextResult(
    { ...(threadId ? { threadId } : {}), messages: targets.length, folder: first ? dirname(first) : undefined, saved, failed, skipped, ...(risk ? { risk } : {}) },
    false,
    saved.map((entry) => attachmentSource(entry.emailId, entry.attachment)),
  );
}
