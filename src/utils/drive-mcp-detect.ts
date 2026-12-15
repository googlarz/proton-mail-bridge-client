// A read-only, offline guess at whether the Proton Drive MCP (proton-drive-mcp) is set up on this computer. Only the model sees
// the MCP servers connected to a client, so this server cannot ask; it looks where such a server would be configured: the
// Claude Desktop config, the Claude Extensions folder, and ~/.claude.json. Only the name of an entry and the package it starts
// are looked at, no network is used, and nothing from a config (above all no env value) is ever returned or printed.
// A negative result means "not found here", never "absent": the server may be configured by another client.

import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DRIVE_MCP_URL = "https://github.com/googlarz/proton-drive-mcp";
const DRIVE_PATTERN = /proton[-_ .]?drive/i;

export interface DriveMcpCheck {
  /** true when an entry that looks like the Proton Drive MCP was found. */
  found: boolean;
  /** "found" or "not found (heuristic)"; never "absent". */
  status: string;
  /** Where something was found: the place and the entry's name (never its command or env). */
  matches: Array<{ source: string; name: string }>;
  /** The places that were looked at. */
  checked: string[];
  note: string;
}

export interface DriveMcpDeps {
  home?: string;
  platform?: NodeJS.Platform;
  appData?: string;
  xdgConfigHome?: string;
}

function claudeDesktopDir(deps: Required<Pick<DriveMcpDeps, "home" | "platform">> & DriveMcpDeps): string {
  if (deps.platform === "darwin") return join(deps.home, "Library", "Application Support", "Claude");
  if (deps.platform === "win32") return join(deps.appData ?? join(deps.home, "AppData", "Roaming"), "Claude");
  return join(deps.xdgConfigHome ?? join(deps.home, ".config"), "Claude");
}

// The npm package (or command) name of the Proton Drive MCP, alone: "proton-drive-mcp", "@scope/proton-drive-mcp", either with a @version.
// An argument that merely contains "ProtonDrive" somewhere (a path to a sync folder, say) is not a match.
const DRIVE_PACKAGE = /^(@[\w.-]+\/)?proton-drive-mcp(@[\w.^~<>=*-]+)?$/i;

// Names of the servers in an mcpServers object that look like Proton Drive: by the entry's name, or by starting the known package.
function matchingServers(servers: unknown): string[] {
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const names: string[] = [];
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const command = typeof record.command === "string" ? (record.command.split(/[\\/]/).pop() ?? "") : "";
    const args = Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === "string") : [];
    if (DRIVE_PATTERN.test(name) || DRIVE_PACKAGE.test(command) || args.some((arg) => DRIVE_PACKAGE.test(arg))) names.push(name);
  }
  return names;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

export async function detectDriveMcp(deps: DriveMcpDeps = {}): Promise<DriveMcpCheck> {
  const home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform;
  const resolved = { ...deps, home, platform, appData: deps.appData ?? process.env.APPDATA, xdgConfigHome: deps.xdgConfigHome ?? process.env.XDG_CONFIG_HOME };
  const desktop = claudeDesktopDir(resolved);
  const matches: DriveMcpCheck["matches"] = [];
  const checked = ["Claude Desktop config (mcpServers)", "Claude Extensions folder", "~/.claude.json (mcpServers)"];

  const desktopConfig = (await readJson(join(desktop, "claude_desktop_config.json"))) as { mcpServers?: unknown } | undefined;
  for (const name of matchingServers(desktopConfig?.mcpServers)) matches.push({ source: "Claude Desktop config", name });

  try {
    for (const entry of await readdir(join(desktop, "Claude Extensions"), { withFileTypes: true })) {
      if (DRIVE_PATTERN.test(entry.name)) matches.push({ source: "Claude Extensions", name: entry.name });
    }
  } catch {
    // no such folder: nothing installed that way
  }

  const claudeJson = (await readJson(join(home, ".claude.json"))) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> } | undefined;
  for (const name of matchingServers(claudeJson?.mcpServers)) matches.push({ source: "~/.claude.json", name });
  for (const project of Object.values(claudeJson?.projects ?? {})) {
    for (const name of matchingServers(project?.mcpServers)) matches.push({ source: "~/.claude.json (a project)", name });
  }

  const found = matches.length > 0;
  return {
    found,
    status: found ? "found" : "not found (heuristic)",
    matches,
    checked,
    note: found
      ? "Looks configured. Whether it is connected and signed in only the assistant can tell (it needs the drive_upload and drive_share_set_url tools)."
      : `Not found in the places checked (config files only; another client may still have it). To send files over 25 MB as a Proton Drive link, install proton-drive-mcp: ${DRIVE_MCP_URL}`,
  };
}

/** One line for a terminal or a report. */
export function driveMcpLine(check: DriveMcpCheck): string {
  return check.found
    ? `Proton Drive MCP: found (heuristic) in ${[...new Set(check.matches.map((match) => `${match.source}: ${match.name}`))].join("; ")}`
    : `Proton Drive MCP: not found (heuristic). Needed only to send files over 25 MB as a Drive link: ${DRIVE_MCP_URL}`;
}
