import type { EmailAttachmentInput } from "../types/index.js";
import { assertAttachmentsWithinLimit, collectAttachmentFiles, parseAttachmentPaths, type AttachmentFileConfig } from "../utils/attachment-files.js";
import { optionalAttachmentList } from "./args.js";

// What a tool attaches to a message: the base64 `attachments` plus the files named in `attachmentPaths`, read from disk now.
// `base` are attachments the message already has (a draft's own, those of a forwarded message). The size limit counts all of
// them and is applied before any file is read; nothing is returned (so nothing can be saved or sent) when it is exceeded.
// Undefined when the call attaches nothing and there is no base, so "not given" stays distinguishable from "none".
export async function collectAttachments(
  args: Record<string, unknown>,
  config: AttachmentFileConfig,
  base?: readonly EmailAttachmentInput[],
): Promise<EmailAttachmentInput[] | undefined> {
  const given = optionalAttachmentList(args.attachments);
  const specs = parseAttachmentPaths(args.attachmentPaths);
  if (given === undefined && specs.length === 0 && base === undefined) return undefined;
  const files = await collectAttachmentFiles(config, specs, [...(base ?? []), ...(given ?? [])]);
  // Attaching a file again replaces the copy a draft already holds instead of duplicating it.
  const fresh = new Set(files.map((file) => file.sourcePath));
  const kept = (base ?? []).filter((attachment) => !attachment.sourcePath || !fresh.has(attachment.sourcePath));
  const all = [...kept, ...(given ?? []), ...files];
  assertAttachmentsWithinLimit(config, all);
  return all;
}
