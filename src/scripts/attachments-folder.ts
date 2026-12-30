// The one place the attachment folder is chosen: a person at a terminal (the `setup-attachments` command and a step of the Claude
// Desktop setup wizard). There is deliberately NO MCP tool for this: a tool that could set or widen the folder would let a
// prompt-injected message widen what the server may read and write. This module only picks and checks the folder; the callers
// write the setting into the Claude Desktop config through the installer's own writer.

import { existsSync, readdirSync } from "node:fs";
import { lstat, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type AttachFolderPolicyContext, attachFolderProblem } from "../utils/attach-folder-policy.js";
import { DEFAULT_DRIVE_FOLDER, driveFolderOrDefault } from "../utils/attachment-files.js";

export interface FolderTerminal {
  /** Shows the text and returns the line the person typed ("" when the input ended). */
  ask(text: string): Promise<string>;
  write(text: string): void;
}

export interface FolderContext extends AttachFolderPolicyContext {
  driveFolder?: string;
}

export const FOLDER_WARNING =
  "Everything inside this folder, dotfiles and subfolders included, can be attached to mail the assistant sends (after your approval, if you turned approval on). Use a folder that holds nothing private.";

export const RESTART_NOTICE = "Restart Claude Desktop (quit it fully and open it again) for the change to take effect.";

export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") || path.startsWith("~\\") ? join(home, path.slice(2)) : path;
}

/**
 * Checks a folder a person typed and creates it (mode 0700) when it does not exist. The rules are those of the server at start
 * (attach-folder-policy): refused are a relative path, a filesystem root, the home directory or anything above it, the server's data
 * directory (and inside or above it, a link into it included), keys and credentials (~/.ssh, ~/.gnupg, ~/.aws, ~/.config), the Claude
 * Desktop configuration folder (and any folder above it) and this program's own install folder. A path that is not a folder, and a
 * symbolic link that points nowhere, are refused too.
 */
export async function validateAttachmentsFolder(input: string, context: FolderContext): Promise<{ path: string; created: boolean }> {
  const home = context.home ?? homedir();
  const typed = expandHome(input.trim(), home);
  if (!typed) throw new Error("No folder given.");
  if (typed.includes("\0")) throw new Error("The folder contains a NUL character.");
  if (!isAbsolute(typed)) throw new Error(`The folder must be an absolute path (got "${input.trim()}"). Write the whole path, or start it with ~/.`);
  const path = resolve(typed);
  const problem = attachFolderProblem(path, { ...context, home });
  if (problem) throw new Error(`${path} ${problem}`);

  const linked = await lstat(path).then(() => true, () => false);
  if (linked) {
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new Error(`${path} is a symbolic link that points nowhere.`);
    if (!info.isDirectory()) throw new Error(`${path} exists but is not a folder.`);
    return { path, created: false };
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  return { path, created: true };
}

/** The Proton Drive sync folders found on this computer. */
export function protonDriveRoots(context: Pick<FolderContext, "home" | "platform">): string[] {
  const home = context.home ?? homedir();
  const platform = context.platform ?? process.platform;
  const roots: string[] = [join(home, "Proton Drive"), join(home, "ProtonDrive")];
  if (platform === "darwin") {
    try {
      for (const entry of readdirSync(join(home, "Library", "CloudStorage"))) if (/^ProtonDrive/i.test(entry)) roots.push(join(home, "Library", "CloudStorage", entry));
    } catch {
      // no CloudStorage folder
    }
  }
  return roots.filter((candidate) => existsSync(candidate));
}

/** Folders worth suggesting: Mail and Shared inside a Proton Drive sync folder if one is found, and a dedicated plain folder. Never "Public". */
export function suggestFolders(context: Pick<FolderContext, "home" | "platform" | "driveFolder">): string[] {
  const home = context.home ?? homedir();
  const suggestions: string[] = [];
  for (const root of protonDriveRoots(context)) {
    suggestions.push(join(root, context.driveFolder ?? DEFAULT_DRIVE_FOLDER), join(root, "Shared"));
  }
  suggestions.push(join(home, "Mail attachments"));
  return [...new Set(suggestions)];
}

/**
 * Asks for the folder (suggestions numbered, or a path typed) until it passes the checks; an empty answer skips. Creates the folder.
 * `initial` (from --dir) is used as the first answer but is still shown and checked like a typed one.
 */
export async function chooseAttachmentsFolder(terminal: FolderTerminal, context: FolderContext, initial?: string): Promise<{ path: string; created: boolean } | undefined> {
  const home = context.home ?? homedir();
  const options = suggestFolders(context);
  terminal.write("\nFolder for attachments\n");
  terminal.write("The assistant can attach files from one folder you choose, and nothing outside it. Suggestions:\n");
  for (const [index, option] of options.entries()) terminal.write(`  ${index + 1}. ${option}\n`);
  terminal.write(`If you use the Proton Drive app, a folder named "${context.driveFolder ?? DEFAULT_DRIVE_FOLDER}" or "Shared" inside its sync folder lets files you receive be uploaded and shared from there. (Not "Public": it is not known to be publicly shared.)\n`);
  terminal.write(`${FOLDER_WARNING}\n`);
  let answer = initial;
  for (;;) {
    if (answer === undefined) answer = await terminal.ask("Folder (number or full path, empty to skip): ");
    const typed = answer.trim();
    if (!typed) return undefined;
    const picked = /^\d+$/.test(typed) ? options[Number(typed) - 1] : typed;
    if (!picked) {
      terminal.write(`There is no suggestion ${typed}.\n`);
      answer = undefined;
      continue;
    }
    try {
      const result = await validateAttachmentsFolder(picked, { ...context, home });
      terminal.write(`${result.created ? "Created" : "Using"} ${result.path}\n`);
      return result;
    } catch (error) {
      terminal.write(`${error instanceof Error ? error.message : String(error)}\n`);
      answer = undefined; // ask again, whether the bad answer came from --dir or from the person
    }
  }
}

export interface SetupAttachmentsOptions {
  /** Claude Desktop config to write (default: the real one). */
  configPath?: string;
  serverName?: string;
  /** From --dir: the first answer, still checked. */
  dir?: string;
  home?: string;
  platform?: NodeJS.Platform;
  /** Data directories to keep out of the folder, in addition to the one in the config and the default. */
  extraDataDirs?: string[];
}

export interface SetupAttachmentsResult {
  changed: boolean;
  folder?: string;
  downloadDirSet?: boolean;
  configPath?: string;
}

/**
 * The person's side of the attachment folder: choose it, check it, create it, and write PROTONMAIL_ALLOW_ATTACH_DIR (and, only if unset
 * and they agree, PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR) into the Claude Desktop config with the installer's own writer. Never printed:
 * any other value of that config.
 */
export async function setupAttachmentsFolder(terminal: FolderTerminal, options: SetupAttachmentsOptions = {}): Promise<SetupAttachmentsResult> {
  const { readClaudeDesktopServerEnv, setClaudeDesktopServerEnv, resolveClaudeDesktopConfigPath, resolveClaudeDesktopRuntimeDir } = await import("./install-claude-desktop.js");
  const home = options.home ?? homedir();
  const env = await readClaudeDesktopServerEnv({ configPath: options.configPath, serverName: options.serverName });
  const dataDirs = [join(home, ".proton-mail-bridge-client"), ...(env.PROTONMAIL_DATA_DIR ? [env.PROTONMAIL_DATA_DIR] : []), ...(options.extraDataDirs ?? [])];
  // Read the way the server reads it, but a bad value is only ignored here: it never reaches the screen.
  const driveFolder = driveFolderOrDefault(env.PROTONMAIL_DRIVE_FOLDER);
  if (env.PROTONMAIL_ALLOW_ATTACH_DIR) terminal.write(`Currently allowed: ${env.PROTONMAIL_ALLOW_ATTACH_DIR} (choosing a folder replaces it).\n`);
  // Never the config being written, nor the runtime Claude Desktop starts the server from.
  const chosen = await chooseAttachmentsFolder(
    terminal,
    { home, platform: options.platform, dataDirs, driveFolder, claudeConfigFiles: [resolveClaudeDesktopConfigPath(options.configPath)], denyDirs: [resolveClaudeDesktopRuntimeDir()] },
    options.dir,
  );
  if (!chosen) {
    terminal.write("No folder chosen; nothing was changed. Files can then only be attached as base64 (attachments).\n");
    return { changed: false };
  }
  // Replacing a folder that is already set changes what the assistant may read: only on an explicit yes from the person, whether the
  // new folder came from --dir or was typed. (There is no --yes: this command only runs at a terminal.)
  const current = env.PROTONMAIL_ALLOW_ATTACH_DIR?.trim();
  if (current && resolve(current) !== chosen.path) {
    const answer = (await terminal.ask(`A folder is already set: ${current}\nReplace it with ${chosen.path}? [y/N]: `)).trim().toLowerCase();
    if (!["y", "yes"].includes(answer)) {
      terminal.write("Kept the current folder; nothing was changed.\n");
      return { changed: false };
    }
  }
  const update: Record<string, string> = { PROTONMAIL_ALLOW_ATTACH_DIR: chosen.path };
  let downloadDirSet = false;
  if (!env.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR) {
    const answer = (await terminal.ask(`Also save received attachments into ${chosen.path} (PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR is not set)? [y/N]: `)).trim().toLowerCase();
    if (["y", "yes"].includes(answer)) {
      update.PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR = chosen.path;
      downloadDirSet = true;
    }
  }
  const written = await setClaudeDesktopServerEnv({ configPath: options.configPath, serverName: options.serverName, env: update });
  terminal.write(`Saved to ${written.configPath}: ${Object.keys(update).join(", ")}.\n`);
  terminal.write(`${RESTART_NOTICE}\n`);
  return { changed: true, folder: chosen.path, downloadDirSet, configPath: written.configPath };
}
