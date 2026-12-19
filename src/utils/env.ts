// Reading optional PROTONMAIL_* values. Claude Desktop passes an optional bundle setting the user left blank as its
// literal template ("${user_config.embeddings_url}") instead of an empty string, so such a value means "not set":
// used as a URL, a path, a command or a signature it would make the server exit, or end up in sent mail.

import { homedir } from "node:os";

export function isUnfilledPlaceholder(value: string): boolean {
  return value.startsWith("${");
}

// The trimmed value, or undefined when it is missing, empty, or an unfilled placeholder.
export function optionalEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw && !isUnfilledPlaceholder(raw) ? raw : undefined;
}

// A path setting whose default in the bundle is "${HOME}/...": some hosts pass that default without expanding it.
export function optionalPathEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const home = /^\$\{HOME\}(?=$|[/\\])/;
  if (home.test(raw)) return raw.replace(home, () => homedir());
  return isUnfilledPlaceholder(raw) ? undefined : raw;
}
