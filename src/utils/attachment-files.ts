// Outgoing attachments read from files on disk (attachmentPaths), and the size policy for everything attached to a message.
// Files are read only from inside PROTONMAIL_ALLOW_ATTACH_DIR: no path that leaves it (lexically or through a link), no
// symbolic link anywhere below it, only regular files with no other hard link, never the server's own data directory. Sizes are checked on the opened
// file BEFORE a byte is read, so a huge file is refused without loading it.

import { constants, realpathSync, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { EmailAttachmentInput } from "../types/index.js";
import { isPathInside, sanitizeFileName } from "./helpers.js";
import { isInsideServerState, type ServerStateConfig } from "./server-state-paths.js";

/** Proton Mail's documented cap on the attachments of one message (25 MB, from Proton's support page). Not a verified server limit: override with PROTONMAIL_MAX_ATTACHMENT_BYTES. */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** The highest value PROTONMAIL_MAX_ATTACHMENT_BYTES may take: attachments are held in memory (as base64 too), so the limit must stay bounded. */
export const MAX_ATTACHMENT_BYTES_CEILING = 100 * 1024 * 1024;
/** The Proton Drive folder the recipe suggests for uploads (PROTONMAIL_DRIVE_FOLDER). Only a hint in messages; it grants nothing. */
export const DEFAULT_DRIVE_FOLDER = "Mail";
const DRIVE_FOLDER_SHAPE = /^[\p{L}\p{N} ._\-/]{1,100}$/u;
/** Whether a PROTONMAIL_DRIVE_FOLDER value is acceptable: plain text, short, no ".." segment. */
export const isDriveFolderName = (value: string): boolean => DRIVE_FOLDER_SHAPE.test(value) && !value.split("/").includes("..");
/** The folder name from an env value, or the default when it is unset, an unfilled "${...}" or not acceptable (never echoed). */
export function driveFolderOrDefault(raw: string | undefined): string {
  const value = raw?.trim();
  return value && !value.startsWith("${") && isDriveFolderName(value) ? value : DEFAULT_DRIVE_FOLDER;
}
export const PROTON_DRIVE_MCP_URL = "https://github.com/googlarz/proton-drive-mcp";
/** Most files one call may attach from disk. */
export const MAX_ATTACHMENT_FILES = 20;

export interface AttachmentFileSpec {
  path: string;
  filename?: string;
  contentType?: string;
}

export interface AttachmentFileConfig extends ServerStateConfig {
  runtime?: ServerStateConfig["runtime"] & { allowAttachDir?: string; maxAttachmentBytes?: number; driveFolder?: string };
}

/** A file that passed every guard, not yet read. */
export interface AttachmentFileInfo {
  /** The real path the file was opened by. */
  path: string;
  filename: string;
  contentType: string;
  size: number;
}

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html", ".htm": "text/html",
  ".json": "application/json", ".xml": "application/xml", ".zip": "application/zip", ".gz": "application/gzip", ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".heic": "image/heic", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text", ".ods": "application/vnd.oasis.opendocument.spreadsheet", ".ics": "text/calendar", ".eml": "message/rfc822",
};
const CONTENT_TYPE_SHAPE = /^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*$/;

export function contentTypeForFile(filename: string): string {
  return CONTENT_TYPES[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

const invalid = (message: string) => new McpError(ErrorCode.InvalidParams, message);

/** attachmentPaths as given to a tool: an array of paths, or of {path, filename?, contentType?}. Nothing is touched on disk here. */
export function parseAttachmentPaths(value: unknown): AttachmentFileSpec[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid("attachmentPaths must be an array of file paths (strings, or objects with path and optionally filename and contentType).");
  if (value.length > MAX_ATTACHMENT_FILES) throw invalid(`attachmentPaths lists ${value.length} files; at most ${MAX_ATTACHMENT_FILES} may be attached in one call.`);
  return value.map((item, index) => {
    const entry = typeof item === "string" ? { path: item } : item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
    const path = typeof entry?.path === "string" ? entry.path : "";
    if (!path.trim()) throw invalid(`attachmentPaths[${index}] must be a file path (a string, or an object with a path).`);
    if (path.includes("\0")) throw invalid(`attachmentPaths[${index}] contains a NUL character.`);
    const filename = typeof entry?.filename === "string" && entry.filename.trim() ? entry.filename.trim() : undefined;
    const contentType = typeof entry?.contentType === "string" && entry.contentType.trim() ? entry.contentType.trim() : undefined;
    if (contentType && !CONTENT_TYPE_SHAPE.test(contentType)) throw invalid(`attachmentPaths[${index}].contentType must look like type/subtype, got "${contentType}".`);
    return { path, filename, contentType };
  });
}

/** Whether a call asks for files from disk (used by the gates that treat that as riskier than base64 attachments). */
export function hasAttachmentPaths(args: Record<string, unknown>): boolean {
  return Array.isArray(args.attachmentPaths) && args.attachmentPaths.length > 0;
}

// MB with one decimal; under 0.1 MB the exact bytes, so a small limit never reads "0.0 MB".
const megabytes = (bytes: number) => (bytes < 0.1 * 1024 * 1024 ? `${bytes} bytes` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

export function attachmentLimit(config: AttachmentFileConfig): number {
  return config.runtime?.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
}

export interface SizedAttachment {
  name: string;
  bytes: number;
  /** The file it was read from, so a copy that is being replaced is not counted twice. */
  sourcePath?: string;
}

/**
 * What the model is told to do about a file too big for mail. It never acts on this server's behalf: the Proton Drive MCP is a
 * separate server only the model can see, so this says what to do when it is there and what to offer the user when it is not.
 * `folder` is only a suggested Drive folder name (PROTONMAIL_DRIVE_FOLDER); it grants nothing.
 */
export function driveRecipe(folder: string = DEFAULT_DRIVE_FOLDER): string {
  return "For a file this big, a Proton Drive share link can be sent instead, but ASK THE USER FIRST: do not upload anything to Drive or create a share link until they have said yes. "
    + `If the tools drive_upload and drive_share_set_url (the Proton Drive MCP) are available, then after the user agrees: keep the file on disk, drive_upload it (localPath, remotePath, suggested Drive folder "${folder}"), `
    + "then drive_share_set_url with a password and an expiration, put the link in the message body, and send the password through a different channel than this message. "
    + `If those tools are not available, tell the user that sending big files needs the Proton Drive MCP (${PROTON_DRIVE_MCP_URL}) and offer to explain how to install it; do not try to upload any other way.`;
}

/** Throws, with the way around it, when the attachments together are larger than the limit. Nothing has been sent, queued or saved at that point. */
export function assertAttachmentBudget(items: readonly SizedAttachment[], maxBytes: number, driveFolder?: string): void {
  const total = items.reduce((sum, item) => sum + item.bytes, 0);
  if (total <= maxBytes) return;
  const largest = items.reduce((best, item) => (item.bytes > best.bytes ? item : best), items[0]);
  throw invalid(
    `The attachments total ${megabytes(total)}, over the ${megabytes(maxBytes)} limit for one message (PROTONMAIL_MAX_ATTACHMENT_BYTES; Proton Mail caps attachments at 25 MB). `
    + `The largest is "${largest.name}" (${megabytes(largest.bytes)}). Nothing was sent, queued or saved. ${driveRecipe(driveFolder)}`,
  );
}

export function normalizeAttachmentBase64(content: string): string {
  const clean = content.replace(/[ \t\r\n]/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw invalid("Attachment content must be valid base64 with correct padding.");
  }
  return clean;
}

// New input is validated in args.ts. Older drafts can omit padding or contain line breaks.
export const sizedBase64 = (attachments: readonly EmailAttachmentInput[]): SizedAttachment[] =>
  attachments.map((attachment) => ({ name: attachment.filename, bytes: Buffer.byteLength(attachment.content.replace(/[ \t\r\n]/g, ""), "base64"), sourcePath: attachment.sourcePath }));

/** The size policy for base64 attachments already in hand (given by the caller, taken from a forwarded message, or stored in a draft). */
export function assertAttachmentsWithinLimit(config: AttachmentFileConfig, attachments: readonly EmailAttachmentInput[]): void {
  assertAttachmentBudget(sizedBase64(attachments), attachmentLimit(config), config.runtime?.driveFolder);
}

/**
 * The error when a folder setting is missing. Only the person can set it (a command they run, never a tool: a prompt-injected
 * message must not be able to widen what the server may read or write), so the model is told to ask them and to point them to it.
 */
export function attachFolderHelp(driveFolder: string = DEFAULT_DRIVE_FOLDER, setting = "PROTONMAIL_ALLOW_ATTACH_DIR"): string {
  const purpose = setting === "PROTONMAIL_ALLOW_ATTACH_DIR" ? "files may be attached from" : "received attachments may be saved to";
  return `${setting} is not set, so no local folder is allowed yet (${purpose}). ASK THE USER which local folder to use; do not pick one yourself or try to set it. `
    + `Suggest a folder named "${driveFolder}" or "Shared" inside their Proton Drive sync folder (do not suggest "Public": it is not known to be publicly shared), or a dedicated plain folder. `
    + "Only the user can set it, by running `proton-mail-bridge-client setup-attachments` in a terminal (or the setup-claude-desktop wizard) and restarting Claude Desktop afterwards. "
    + (setting === "PROTONMAIL_ALLOW_ATTACH_DIR"
      ? "Everything inside that folder, dotfiles included, can then be attached, so it should hold nothing private. Until then, small files can be passed as base64 in `attachments`."
      : "The server writes only inside that folder, so it should be one dedicated to received files.");
}

function notAllowed(spec: AttachmentFileSpec, why: string): McpError {
  return invalid(`attachmentPaths: "${spec.path}" ${why}`);
}

interface OpenedFile extends AttachmentFileInfo {
  handle: FileHandle;
  mtimeMs: number;
}

// Opens one file for reading after every check. The path is walked below the real allowed directory one component at a time
// with lstat, so a link anywhere (the file, a parent folder, dangling or not) is refused; the file is then opened without
// following a link and without blocking, and the opened handle is compared with what the walk saw (same device and inode)
// so a swap between check and open is caught.
async function openAttachmentFile(spec: AttachmentFileSpec, allowDir: string, serverState: ServerStateConfig): Promise<OpenedFile> {
  const absDir = resolve(allowDir);
  let realDir: string;
  try {
    realDir = await realpath(absDir);
  } catch {
    throw invalid(`PROTONMAIL_ALLOW_ATTACH_DIR (${absDir}) does not exist or cannot be read.`);
  }
  const requested = isAbsolute(spec.path) ? resolve(spec.path) : resolve(absDir, spec.path);
  // The folder may be given by a path through a link (/var on macOS) or by its real path: both spellings are the same folder.
  const base = isPathInside(absDir, requested, sep) ? absDir : isPathInside(realDir, requested, sep) ? realDir : undefined;
  if (!base) throw notAllowed(spec, "is outside PROTONMAIL_ALLOW_ATTACH_DIR; only files inside that folder can be attached.");
  const parts = relative(base, requested).split(sep).filter(Boolean);
  if (parts.length === 0) throw notAllowed(spec, "is the allowed folder itself, not a file.");

  let current = realDir;
  let linked: Stats | undefined;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    try {
      linked = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notAllowed(spec, "does not exist.");
      throw error;
    }
    if (linked.isSymbolicLink()) throw notAllowed(spec, "is, or lies inside, a symbolic link; links are never followed. Attach the real file.");
    if (index < parts.length - 1 && !linked.isDirectory()) throw notAllowed(spec, "has a path component that is not a folder.");
  }
  if (!linked?.isFile()) throw notAllowed(spec, "is not a regular file (a folder, pipe, socket or device cannot be attached).");
  if (isInsideServerState(current, serverState)) throw notAllowed(spec, "is inside this server's own data directory or configuration, which is never attached.");

  let handle: FileHandle;
  try {
    handle = await open(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw notAllowed(spec, "is a symbolic link; links are never followed.");
    if (code === "ENOENT") throw notAllowed(spec, "does not exist.");
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notAllowed(spec, "is not a regular file.");
    // A second name for a file may belong to one outside the folder, and nothing on the file says which.
    if (info.nlink > 1) throw notAllowed(spec, "has more than one hard link, so it may be a file from outside PROTONMAIL_ALLOW_ATTACH_DIR; attach a copy of it instead.");
    // Windows file ids are not reliable enough to compare; the walk above and the real path check below still apply there.
    if (process.platform !== "win32" && (info.dev !== linked.dev || info.ino !== linked.ino)) throw notAllowed(spec, "changed while it was being opened.");
    const after = await realpath(current).catch(() => undefined);
    if (!after || !isPathInside(realDir, after, sep)) throw notAllowed(spec, "changed while it was being opened.");
    const filename = sanitizeFileName(spec.filename ?? basename(current), "attachment");
    return { path: after, filename, contentType: spec.contentType ?? contentTypeForFile(filename), size: info.size, mtimeMs: info.mtimeMs, handle };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readWhole(file: OpenedFile): Promise<Buffer> {
  const buffer = Buffer.alloc(file.size);
  let offset = 0;
  while (offset < file.size) {
    const { bytesRead } = await file.handle.read(buffer, offset, file.size - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset !== file.size) throw invalid(`attachmentPaths: "${file.path}" became shorter while it was being read.`);
  const after = await file.handle.stat();
  if (after.size !== file.size || after.mtimeMs !== file.mtimeMs) throw invalid(`attachmentPaths: "${file.path}" changed while it was being read.`);
  return buffer;
}

function keepUnreplaced<T extends { sourcePath?: string }>(existing: readonly T[], paths: readonly string[]): T[] {
  const fresh = new Set(paths);
  const folded = new Set(paths.map((path) => path.toLowerCase()));
  return existing.filter(({ sourcePath }) => {
    if (!sourcePath) return true;
    if (fresh.has(sourcePath)) return false;
    // Older drafts kept the requested spelling. Confirm aliases on disk so a.txt and A.txt can still be distinct.
    if (!folded.has(sourcePath.toLowerCase())) return true;
    try {
      return !fresh.has(realpathSync.native(sourcePath));
    } catch {
      return true;
    }
  });
}

/**
 * The files of attachmentPaths, checked and (unless `read` is false) read. `existing` are the attachments already on the message
 * (base64 ones), counted in the size limit. The limit is applied to the sizes of the opened files BEFORE any file is read.
 */
export async function loadAttachmentFiles(
  config: AttachmentFileConfig,
  specs: readonly AttachmentFileSpec[],
  options: { existing?: readonly SizedAttachment[]; read: boolean },
): Promise<Array<AttachmentFileInfo & { content?: string }>> {
  if (specs.length === 0) return [];
  const allowDir = config.runtime?.allowAttachDir?.trim();
  if (!allowDir) throw invalid(attachFolderHelp(config.runtime?.driveFolder));
  const opened: OpenedFile[] = [];
  try {
    for (const spec of specs) opened.push(await openAttachmentFile(spec, allowDir, config));
    // A copy of a file that is being attached again replaces the old one: it is not counted twice.
    const kept = keepUnreplaced(options.existing ?? [], opened.map((file) => file.path));
    assertAttachmentBudget([...kept, ...opened.map((file) => ({ name: file.filename, bytes: file.size }))], attachmentLimit(config), config.runtime?.driveFolder);
    const result: Array<AttachmentFileInfo & { content?: string }> = [];
    for (const file of opened) {
      const { handle, mtimeMs, ...info } = file;
      result.push(options.read ? { ...info, content: (await readWhole(file)).toString("base64") } : info);
    }
    return result;
  } finally {
    await Promise.all(opened.map((file) => file.handle.close().catch(() => undefined)));
  }
}

export function mergeAttachmentFiles(config: AttachmentFileConfig, existing: readonly EmailAttachmentInput[], files: readonly EmailAttachmentInput[]): EmailAttachmentInput[] {
  const kept = keepUnreplaced(existing, files.flatMap((file) => file.sourcePath ? [file.sourcePath] : []));
  const all = [...kept, ...files];
  assertAttachmentsWithinLimit(config, all);
  return all;
}

/** Files of attachmentPaths as message attachments, checked together with those already given. */
export async function collectAttachmentFiles(
  config: AttachmentFileConfig,
  specs: readonly AttachmentFileSpec[],
  existing: readonly EmailAttachmentInput[],
): Promise<EmailAttachmentInput[]> {
  const files = await loadAttachmentFiles(config, specs, { existing: sizedBase64(existing), read: true });
  return files.map((file) => ({ filename: file.filename, content: file.content ?? "", contentType: file.contentType, contentDisposition: "attachment", sourcePath: file.path }));
}
