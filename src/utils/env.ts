// Reading optional PROTONMAIL_* values. Claude Desktop passes an optional bundle setting the user left blank as its
// literal template ("${user_config.embeddings_url}") instead of an empty string, so such a value means "not set":
// used as a URL, a path, a command or a signature it would make the server exit, or end up in sent mail.

import { homedir } from "node:os";
import { join } from "node:path";

// Only the complete template counts: a value that merely contains or starts with "${" is a real value.
export function isUnfilledPlaceholder(value: string): boolean {
  return /^\$\{user_config\.[A-Za-z0-9_.-]+\}$/.test(value.trim());
}

// The trimmed value, or undefined when it is missing, empty, or an unfilled placeholder.
export function optionalEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw && !isUnfilledPlaceholder(raw) ? raw : undefined;
}

// A path setting whose bundle default is "${HOME}/.proton-mail-bridge-client": some hosts pass it without expanding.
// Only "${HOME}/" plus a plain sub-path is expanded, so the result is always strictly below the home directory;
// "${HOME}", "${HOME}/.." and the like stay as they are and fail the caller's absolute-path check.
export function optionalPathEnv(name: string): string | undefined {
  const raw = optionalEnv(name);
  if (!raw) return undefined;
  const prefix = "${HOME}/";
  if (!raw.startsWith(prefix)) return raw;
  const segments = raw.slice(prefix.length).split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return raw;
  return join(homedir(), ...segments);
}

// A failed deployment substitution must not silently turn a safety setting off.
export function safetyEnv(name: string, field = name.replace(/^PROTONMAIL_/, "").toLowerCase()): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw || (isUnfilledPlaceholder(raw) && raw === `\${user_config.${field}}`)) return undefined;
  if (raw.includes("${")) throw new Error(`${name} contains an unresolved placeholder. Set a value or unset it.`);
  return raw;
}
