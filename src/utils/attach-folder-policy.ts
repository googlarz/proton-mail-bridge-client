// Which folders may never be the attachment folder (PROTONMAIL_ALLOW_ATTACH_DIR). One set of rules for the person who chooses the
// folder (the setup wizard and `setup-attachments`) and for the server at start, so a value set by hand in the environment or the
// Desktop bundle's picker is held to the same checks. Everything inside the folder, dotfiles included, can be attached, so a folder
// that holds keys, credentials, this server's data or its own configuration must never be one.

import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { msixClaudeConfigs } from "./claude-config.js";
import { isPathInside } from "./helpers.js";

export interface AttachFolderPolicyContext {
  home?: string;
  platform?: NodeJS.Platform;
  /** The server's data directories: the folder may be none of them, nor inside one, nor contain one. */
  dataDirs: string[];
  /** Where this program is installed (default: the folder this file was loaded from, two levels up). */
  installDir?: string;
  /** More folders that must not be, or be inside, the attachment folder (for example the Claude Desktop runtime). */
  denyDirs?: string[];
  /** The Claude Desktop config files in use (the one being written, or CLAUDE_DESKTOP_CONFIG_PATH): no folder may contain one. */
  claudeConfigFiles?: string[];
  appData?: string;
  localAppData?: string;
  xdgConfigHome?: string;
  /** "save": the folder is one the server writes received files into (PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR). */
  use?: "attach" | "save";
}

// How a path is compared. The disks of macOS and Windows ignore case (and macOS Unicode form), so both are compared that way, also on a
// disk that does not: refusing too much is the safe side.
function comparable(path: string, platform: NodeJS.Platform): string {
  if (platform !== "darwin" && platform !== "win32") return path;
  // Upper then lower case also folds letters such as the long s, which lower case alone leaves as they are.
  const folded = path.normalize("NFD").toUpperCase().toLowerCase().normalize("NFC");
  // Windows drops trailing dots and spaces from a name; macOS shows the data volume a second time under /System/Volumes/Data.
  if (platform === "win32") return folded.replace(/(?<=[^\\/. ])[. ]+(?=[\\/]|$)/g, "");
  return folded.replace(/^\/system\/volumes\/data(?=\/|$)/, "") || "/";
}

// What the file system calls a folder, whatever name led to it; undefined when it does not exist.
function identity(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true });
    return info.ino ? `${info.dev}:${info.ino}` : undefined;
  } catch {
    return undefined;
  }
}

// The path and each folder above it, each with what remains of the path below it.
function ancestors(path: string): { at: string; rest: string[] }[] {
  const found = [{ at: path, rest: [] as string[] }];
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    found.push({ at: dirname(at), rest: [basename(at), ...found[found.length - 1].rest] });
  }
  return found;
}

// Whether `child` is `parent` or lies below it: by name, or because a folder above the child is the very folder that the parent (or its
// nearest existing ancestor) is, with the names below it matching.
function inside(parent: string, child: string, platform: NodeJS.Platform): boolean {
  if (isPathInside(comparable(parent, platform), comparable(child, platform), sep)) return true;
  const anchor = ancestors(parent).find((step) => identity(step.at) !== undefined);
  if (!anchor) return false;
  const id = identity(anchor.at);
  return ancestors(child).some((step) => identity(step.at) === id
    && anchor.rest.every((name, index) => step.rest[index] !== undefined && comparable(name, platform) === comparable(step.rest[index], platform)));
}

// The nearest existing ancestor made real, with the rest appended: the path as it would be once created.
function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(realOf(parent), path.slice(parent.length).replace(/^[\\/]+/, ""));
  }
}

// Every place a path may really lead to: itself, each step of a symbolic link chain (a dangling one too, so a link that points into the
// data directory but whose target does not exist yet is still seen for what it is), and the real path.
function whereItLeads(path: string): string[] {
  const found = [path];
  let current = path;
  for (let step = 0; step < 40; step += 1) {
    let linked = false;
    try {
      linked = lstatSync(current).isSymbolicLink();
    } catch {
      break;
    }
    if (!linked) break;
    try {
      current = resolve(dirname(current), readlinkSync(current));
    } catch {
      break;
    }
    found.push(current);
  }
  found.push(realOf(current));
  return [...new Set(found)];
}

export function claudeDesktopConfigDirs(context: Pick<AttachFolderPolicyContext, "home" | "platform" | "appData" | "localAppData" | "xdgConfigHome">): string[] {
  const home = context.home ?? homedir();
  const platform = context.platform ?? process.platform;
  if (platform === "darwin") return [join(home, "Library", "Application Support", "Claude")];
  if (platform === "win32") return [
    join(context.appData ?? process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Claude"),
    ...msixClaudeConfigs(context.localAppData ?? process.env.LOCALAPPDATA ?? join(home, "AppData", "Local")).map(dirname),
  ];
  return [join(context.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "Claude")];
}

/** The folder this program is installed in (the package root: dist/utils/ or src/utils/ is two levels below it). */
export const installRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Why a folder may not be the attachment folder, or undefined when it may. Checks the path, where each symbolic link on it leads
 * (dangling ones too) and its real path; nothing is created or changed.
 */
export function attachFolderProblem(input: string, context: AttachFolderPolicyContext): string | undefined {
  if (!isAbsolute(input)) return `must be an absolute path (got "${input}").`;
  const path = resolve(input);
  const home = context.home ?? homedir();
  const platform = context.platform ?? process.platform;
  const places = whereItLeads(path);
  const exposed = context.use === "save" ? "written over" : "attached";
  if (places.some((place) => dirname(place) === place)) return `is a filesystem root: it would let everything on this computer be ${exposed}.`;

  const homes = [...new Set([home, realOf(home)])];
  if (places.some((place) => homes.some((candidate) => inside(place, candidate, platform)))) {
    return `is the home directory (or a folder above it): everything private in it could be ${exposed}. Pick or create a dedicated folder inside it.`;
  }

  for (const dataDir of context.dataDirs.filter(Boolean)) {
    const data = resolve(dataDir);
    const datas = [...new Set([data, realOf(data)])];
    if (places.some((place) => datas.some((candidate) => inside(candidate, place, platform) || inside(place, candidate, platform)))) {
      return `is, contains or is inside the server's own data directory (${data}).`;
    }
  }

  const claude = claudeDesktopConfigDirs(context).map((dir) => resolve(dir));
  const sensitive = [
    join(home, ".ssh"), join(home, ".gnupg"), join(home, ".aws"), join(home, ".config"), join(home, ".kube"),
    join(home, "Library", "LaunchAgents"),
    ...claude, context.installDir ?? installRoot(), ...(context.denyDirs ?? []),
  ].map((dir) => resolve(dir));
  for (const dir of sensitive) {
    const dirs = [...new Set([dir, realOf(dir)])];
    if (places.some((place) => dirs.some((candidate) => inside(candidate, place, platform)))) {
      return `is, or is inside, ${dir}, which holds keys, credentials or this program's own files and settings.`;
    }
  }
  // A folder that contains the Claude Desktop configuration (it holds the Bridge password) could attach it, or have it overwritten by a save.
  for (const dir of [...claude, ...(context.claudeConfigFiles ?? []).map((file) => resolve(file))]) {
    const dirs = [...new Set([dir, realOf(dir)])];
    if (places.some((place) => dirs.some((candidate) => inside(place, candidate, platform)))) {
      return `contains the Claude Desktop configuration (${dir}), which holds the Bridge password.`;
    }
  }
  return undefined;
}
