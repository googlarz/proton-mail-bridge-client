import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The Microsoft Store (MSIX) build of Claude Desktop keeps its data outside the classic %APPDATA%. Since October 2026
// that is %LOCALAPPDATA%\\Claude-Data\\claude_<package id>\\; before it was inside the package folder,
// %LOCALAPPDATA%\\Packages\\Claude_<package id>\\LocalCache\\Roaming\\Claude\\ (which now holds only a marker file). The
// config that exists wins (the newest, if both do); with a Claude-Data folder but no config yet, that folder is where
// one belongs.
export function msixClaudeConfigs(localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")): string[] {
  const found: Array<{ path: string; modified: number }> = [];
  const note = (candidate: string) => {
    try {
      found.push({ path: candidate, modified: statSync(candidate).mtimeMs });
    } catch {
      // no config there
    }
  };
  const candidates: string[] = [];
  try {
    for (const entry of readdirSync(join(localAppData, "Claude-Data"))) {
      if (!/^claude_/i.test(entry)) continue;
      candidates.push(join(localAppData, "Claude-Data", entry, "claude_desktop_config.json"));
      note(join(localAppData, "Claude-Data", entry, "claude_desktop_config.json"));
    }
  } catch {
    // no Claude-Data folder
  }
  try {
    for (const entry of readdirSync(join(localAppData, "Packages"))) {
      if (!/^(Claude|AnthropicPBC\.Claude)_/i.test(entry)) continue;
      note(join(localAppData, "Packages", entry, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json"));
    }
  } catch {
    // no Packages folder (not a Store install)
  }
  return [...new Set([...found.sort((a, b) => b.modified - a.modified).map((entry) => entry.path), ...candidates])];
}

export function findMsixClaudeConfig(localAppData?: string): string | undefined {
  return msixClaudeConfigs(localAppData)[0];
}
