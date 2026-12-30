#!/usr/bin/env node

import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants as fsConstants, mkdirSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { homedir, release as osRelease } from "node:os";
import { resolve as resolvePath } from "node:path";
import { detectDriveMcp, driveMcpLine, type DriveMcpCheck } from "./utils/drive-mcp-detect.js";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildConfigFromEnv, createServer, main as startServer, withAudit } from "./index.js";
import { isMainModule } from "./is-main.js";
import { isLikelyAuthenticationError, isLikelyCertificateError, isLikelyConnectionError, isLikelyTlsMismatchError, SimpleIMAPService } from "./services/simple-imap-service.js";
import type { AccountConfig, EmailSummary, ProtonMailConfig, SearchEmailsInput } from "./types/index.js";
import { GrantService, grantStatus, type Grant } from "./services/grant-service.js";
import { GRANTABLE_TOOLS, MAX_GRANT_DAYS, MAX_GRANT_USES } from "./utils/delegation.js";
import { ensureMailboxWriteAllowed, sanitizeRuntimeConfig } from "./utils/runtime-policy.js";
import { CERTIFICATE_HINT, tlsModeFor } from "./utils/tls.js";
import { InvalidArgumentError, isValidEmail, parseEmails } from "./utils/helpers.js";
import { checkForUpdate } from "./utils/update-check.js";
import { healthProblems } from "./utils/health.js";
import { bridgeVersionNote } from "./utils/bridge-version.js";
import { optionalPathEnv, safetyEnv } from "./utils/env.js";
import { parseWhen } from "./utils/dates.js";
import { buildSchedule, defaultSchedulerSystem, findStableAlias, parseTimeOfDay, SCHEDULER_SYSTEMS, type SchedulerSystem } from "./utils/schedule-templates.js";
import { getClaudeDesktopInstallStatus } from "./scripts/check-claude-desktop.js";
import { installClaudeDesktopConfig, printableInstallResult } from "./scripts/install-claude-desktop.js";
import { runClaudeDesktopSetupWizard } from "./scripts/setup-claude-desktop.js";
import { type SetupAttachmentsOptions, type SetupAttachmentsResult, setupAttachmentsFolder } from "./scripts/attachments-folder.js";
import { describeDownloadFolder, ensureDownloadFolder, savesToDisk, OTHER_PATH, USE_PROPOSAL } from "./tools/download-folder.js";
import type { ElicitingServer } from "./utils/approval.js";

let _pkgVersion: string | undefined;
async function getPkgVersion(): Promise<string> {
  if (_pkgVersion) return _pkgVersion;
  const pkg = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  _pkgVersion = pkg.version;
  return _pkgVersion;
}

type CliFlags = Record<string, string | boolean>;

export interface ParsedCliArgs {
  command: string;
  subcommand?: string;
  positionals: string[];
  flags: CliFlags;
  /** Flags that may be given more than once (--attach), every value in the order given. */
  lists?: Record<string, string[]>;
}

// Every flag this CLI reads via isTruthyFlag() below — none of them ever takes a value in
// practice (no command documents `--json false`). Without this set, the parser had no notion
// of which flags are boolean, so a boolean flag placed before a positional argument silently
// swallowed it as that flag's "value": `search --json invoice` set flags.json = "invoice"
// (truthy check fails => plain text, not JSON) and searched with no query at all, matching
// every message instead of the one intended. Listing them here makes such a flag always
// boolean regardless of what follows it, so the next token is correctly left as a positional.
const BOOLEAN_FLAGS = new Set([
  "all", "check", "check-updates", "checkConnections", "mark-seen", "notify", "v", "confirmed", "dry-run", "full", "help", "html", "json", "live",
  "no-attachment-text", "no-check", "permanent", "read", "reply-all", "sent", "starred", "sync", "thread", "unread",
  "unread-only", "unstar", "unstarred", "version", "wait",
]);

// Flags that take a value and may be repeated: each use adds one.
const REPEATABLE_FLAGS = new Set(["attach"]);

// A command-line mistake (unknown flag, malformed number, repeated flag, missing filter):
// reported on stderr and exits 2, as opposed to a runtime failure, which exits 1.
export class CliUsageError extends Error {}

// Option syntax: `--flag value`, `--flag=value` (split at the FIRST `=`, so the value may
// contain more), and `--` ends option parsing (everything after it is positional). A value starting
// with `--` needs the `=` form.
export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: CliFlags = {};
  const lists: Record<string, string[]> = {};
  let optionsEnded = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (optionsEnded) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      optionsEnded = true;
      continue;
    }
    if (token === "-h" || token === "-v") {
      flags[token === "-h" ? "help" : "version"] = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const equals = token.indexOf("=");
    const key = equals === -1 ? token.slice(2) : token.slice(2, equals);
    let value: string | boolean;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      const next = argv[index + 1];
      if (BOOLEAN_FLAGS.has(key)) {
        if (["confirmed", "permanent", "dry-run"].includes(key) && /^(true|false|yes|no|y|n|0|1)$/i.test(next?.trim() ?? "")) {
          throw new CliUsageError(`Use --${key}=true or --${key}=false, without a space.`);
        }
        value = true;
      } else if (next === undefined || next.startsWith("--") || next === "-h" || next === "-v") {
        throw new CliUsageError(`--${key} needs a value.`);
      } else {
        value = next;
        index += 1;
      }
    }

    if (BOOLEAN_FLAGS.has(key) && typeof value === "string" && !/^(1|true|yes|y|0|false|no|n)$/i.test(value.trim())) {
      throw new CliUsageError(`--${key} must be true or false.`);
    }
    if (REPEATABLE_FLAGS.has(key)) {
      if (typeof value !== "string" || !value.trim()) throw new CliUsageError(`--${key} needs a value (--${key} <path>; repeat it for more).`);
      (lists[key] ??= []).push(value);
      continue;
    }
    if (Object.hasOwn(flags, key) && !BOOLEAN_FLAGS.has(key)) {
      throw new CliUsageError(`--${key} was given more than once; pass it a single time.`);
    }
    flags[key] = value;
  }

  const command = positionals[0] || "help";
  const subcommand = command === "claude" ? positionals[1] : undefined;
  const consumed = command === "claude" ? 2 : 1;

  return {
    command,
    subcommand,
    positionals: positionals.slice(consumed),
    flags,
    lists,
  };
}

function cliEntryPath(): string {
  return fileURLToPath(new URL("./index.js", import.meta.url));
}

function printHelp(): void {
  process.stdout.write(
    [
      "  ____  ____   ___ _____ ___  _   _   __  __    _    ___ _     ",
      " |  _ \\|  _ \\ / _ \\_   _/ _ \\| \\ | | |  \\/  |  / \\  |_ _| |    ",
      " | |_) | |_) | | | || || | | |  \\| | | |\\/| | / _ \\  | || |    ",
      " |  __/|  _ <| |_| || || |_| | |\\  | | |  | |/ ___ \\ | || |___",
      " |_|   |_| \\_\\\\___/ |_| \\___/|_| \\_| |_|  |_/_/   \\_\\___|_____|",
      "  Bridge Client  ·  CLI + Claude Desktop MCP for Proton Mail",
      "",
      "Usage:",
      "  proton-mail-bridge <command> [options]",
      "",
      "Commands:",
      "  status                 Show local config, index, runtime, and Claude Desktop status",
      "  doctor                 Verify IMAP, SMTP, and Claude Desktop wiring",
      "  connection-status      Show live IMAP/SMTP connectivity state",
      "  runtime-status         Show runtime policy and background sync state",
      "  sync                   Refresh the local index from Proton Bridge",
      "  index-status           Show local index health and freshness",
      "  folders                List available folders from Proton Bridge",
      "  create-folder <path>   Create a mailbox folder (e.g. Folders/Receipts)",
      "  rename-folder <p> <p2> Rename a folder (or use --to <newPath>)",
      "  delete-folder <path>   Delete an empty folder",
      "  empty-folder <folder>  Permanently empty a folder (--confirmed to execute)",
      "  labels                 List normalized labels from the local index",
      "  threads [query]        List normalized threads from the local index",
      "  brief                  What changed since the last brief (--since --limit --sync --mark-seen --notify)",
      "  digest                 Show inbox digest and top actionable threads",
      "  followups              Show follow-up candidates from the local index",
      "  emails                 List emails from a folder (--folder --limit --offset)",
      "  attachments <emailId>  List attachments for one message",
      "  search [query]         Search indexed mail (default) or live mail with --live",
      "  read <emailId>         Read one email by composite email id",
      "  move <emailId> <fldr>  Move an email to another folder",
      "  archive <emailId>      Archive an email",
      "  trash <emailId>        Move an email to Trash",
      "  restore <emailId>      Restore an email from Trash to Inbox",
      "  mark-read <emailId>    Mark read (--unread to flip)",
      "  star <emailId>         Star an email (--unstar to flip)",
      "  delete <emailId>       Permanently delete an email",
      "  batch <action> <ids…>  Apply action to multiple emails (or --ids)",
      "  bulk-delete            Delete matching emails (--folder --from --dry-run)",
      "  bulk-move <folder>     Move matching emails (--folder --from --dry-run)",
      "  send                   Send an email (--to --subject --body or stdin, --undo-window <s>, --wait)",
      "  reply <emailId>        Reply to an email (--body or stdin, --reply-all)",
      "  forward <emailId>      Forward an email (--to, optional --body or stdin)",
      "  test-email <addr>      Send a test email to verify SMTP (--confirmed if required)",
      "  thread <id>            Fetch a full thread by id",
      "  thread-brief <id>      Summarise a thread (latest in/out, next action)",
      "  thread-action <id> <a> Apply action to all messages in a thread",
      "  actionable             List actionable threads",
      "  document-threads       Find threads with important attachments",
      "  meeting-context <who>  Prep context for a meeting (--domain also accepted)",
      "  stats                  Mailbox counts and analytics sample",
      "  analytics              Detailed mailbox analytics (top senders, busy hours)",
      "  folder-stats [folder]  Live message stats for a folder",
      "  contacts               Contacts ranked by interaction volume",
      "  volume-trends          Daily message counts (--days, default 30)",
      "  watch                  Wait for mailbox changes via IMAP IDLE (--timeout)",
      "  clear-cache            Clear in-memory MCP server caches",
      "  get-logs               Return recent in-memory MCP server logs",
      "  notify                 Daemon: watch INBOX and send a system notification on new mail and when the connection to Bridge breaks or comes back (--folder --timeout)",
      "  drafts                 List local drafts",
      "  remote-drafts          List drafts in the Proton Drafts mailbox",
      "  draft-create           Create a draft (--to --subject --body or stdin)",
      "  draft-read <id>        Read a saved draft",
      "  draft-update <id>      Update a draft (--subject --body --to etc.)",
      "  draft-reply <emailId>  Create a reply draft (--body or stdin, --reply-all)",
      "  draft-forward <id>     Create a forward draft (--to, --body or stdin)",
      "  draft-sync <id>        Sync a local draft to the Proton Drafts mailbox",
      "  draft-send <id>        Send a saved draft",
      "  draft-delete <id>      Delete a saved draft",
      "  draft-thread-reply <id> Create a reply draft for a thread",
      "  grant-create           Give the assistant a narrow, expiring permission to send (--tools --recipients --expires --uses --note); asks you to confirm at a terminal",
      "  grant-list             List the delegation grants in force (--all, --account)",
      "  grant-revoke <id>      Revoke a delegation grant",
      "  tools                  List every MCP tool exposed by the server",
      "  tool <name>            Call any MCP tool with JSON arguments",
      "",
      "Additional 1:1 tool commands (required args positional, rest via --args):",
      ...TOOL_ONLY_COMMANDS.map((entry) => `  ${entry.command.padEnd(23)} ${entry.help}`),
      "",
      "  claude setup           Run the interactive Claude Desktop setup wizard",
      "  claude install         Install or update the Claude Desktop runtime",
      "  claude check           Check Claude Desktop integration status",
      "  claude update          Alias for claude install",
      "  setup-claude-desktop   Run the Claude Desktop setup wizard (works from any install)",
      "  setup-attachments      Choose the folder the assistant may attach files from (you set it; the assistant cannot)",
      "",
      "Global flags:",
      "  --version, -v          Print version and exit",
      "  --json                 Print machine-readable JSON",
      "  --help, -h             Show help for a command (never runs it): proton-mail-bridge send --help",
      "  --flag=value           Same as --flag value; required when the value starts with --",
      "  --                     End of options: everything after it is a plain argument",
      "",
      "Exit codes: 0 success, 1 failure (including a failed doctor/connection check or a failed",
      "  item in batch/bulk runs), 2 usage error (unknown flag, bad number, missing bulk filter).",
      "",
      "Search flags:",
      "  --folder <name>        Limit to one folder",
      "  --limit <n>            Limit results",
      "  --live                 Use live IMAP search instead of the local index",
      "  --sync                 Refresh the local index before indexed search",
      "  --label <name>         Filter by normalized label",
      "  --from <value>         Filter by sender",
      "  --to <value>           Filter by recipient",
      "  --subject <value>      Filter by subject",
      "  --domain <value>       Filter by sender domain",
      "  --dateFrom <value>     Filter from this date/time",
      "  --dateTo <value>       Filter through this date/time",
      "  --read / --unread      Filter by read state",
      "  --starred / --unstarred Filter by star state",
      "",
      "Examples:",
      "  proton-mail-bridge doctor",
      "  proton-mail-bridge sync --folder INBOX --limit 150",
      "  proton-mail-bridge folders --json",
      "  proton-mail-bridge digest --json",
      "  proton-mail-bridge attachments INBOX::25642 --json",
      "  proton-mail-bridge search \"label:inbox invoice\"",
      "  proton-mail-bridge search --live --from openai.com",
      "  proton-mail-bridge read INBOX::25642",
      "  proton-mail-bridge tools",
      "  proton-mail-bridge tool get_connection_status",
      "  proton-mail-bridge tool search_indexed_emails --args '{\"query\":\"invoice\",\"limit\":3}'",
      "  proton-mail-bridge claude check",
    ].join("\n"),
  );
}

// Every hand-written command: usage line, one-line description and the flags it reads.
// `--json`, `--help` and `--version` are accepted by every command and are not repeated
// here. A flag that is not listed for its command is a usage error (exit 2), so this table
// is also what `<command> --help` prints. Table-driven 1:1 tool commands
// (TOOL_ONLY_COMMANDS below) get their spec derived from their own entry.
interface CommandSpec {
  usage: string;
  description: string;
  flags: string[];
}

const BODY_FLAGS = ["body"];
const SEARCH_FLAGS = ["folder", "limit", "live", "sync", "label", "from", "to", "subject", "domain", "dateFrom", "dateTo", "read", "unread", "starred", "unstarred"];
const DRAFT_COPY_FLAGS = ["cc", "bcc", "notes"];
// The draft commands ask for a person's yes (--confirmed) only when they read files from disk and the session needs one.
const DRAFT_ATTACH_FLAGS = ["attach", "confirmed"];
const BULK_FILTER_FLAGS = ["from", "subject", "since", "before"];

export const COMMAND_SPECS: Record<string, CommandSpec> = {
  completion: { usage: "completion <zsh|bash|fish>", description: "Print a shell completion script for the commands and their flags", flags: [] },
  schedule: { usage: "schedule [--job digest|brief] [--at HH:MM] [--system launchd|systemd|cron|schtasks] [--output <file>] [--password-file <file>]", description: "Print the scheduler definition that runs `digest` (or `brief`, as a notification) every day, with the commands to switch it on (installs nothing)", flags: ["job", "at", "system", "output", "password-file"] },
  help: { usage: "help [command]", description: "Show the command list, or the help for one command", flags: [] },
  version: { usage: "version [--check]", description: "Print the version and exit; --check also asks the npm registry whether a newer release exists", flags: ["check"] },
  "setup-attachments": { usage: "setup-attachments [--dir <path>]", description: "Choose the one local folder the assistant may attach files from (PROTONMAIL_ALLOW_ATTACH_DIR) and write it into the Claude Desktop config; asks you at a terminal, creates the folder if missing. Only you can set it: there is no assistant tool for this", flags: ["dir"] },
  "setup-claude-desktop": { usage: "setup-claude-desktop [--no-check]", description: "Run the Claude Desktop setup wizard (works from any install); afterwards it makes a read-only check of your mailbox unless --no-check is given", flags: ["no-check"] },
  claude: { usage: "claude <setup|install|check|update|doctor> [--no-check]", description: "Claude Desktop integration: setup wizard, install or update the runtime, check status (update is an alias for install, doctor for check); --no-check skips the wizard's mailbox check", flags: ["no-check"] },
  status: { usage: "status", description: "Show local config, index, runtime, and Claude Desktop status", flags: [] },
  doctor: { usage: "doctor [--account <slug|address>] [--check-updates]", description: "Verify IMAP, SMTP, and Claude Desktop wiring for every account, or one (exits 1 when the check fails); --check-updates also asks the npm registry for a newer release", flags: ["account", "check-updates"] },
  "connection-status": { usage: "connection-status", description: "Show live IMAP/SMTP connectivity state (exits 1 when either is unreachable)", flags: [] },
  report: { usage: "report", description: "Print a diagnostic summary to paste into a bug report: versions, system, connection modes, flags and per-account state; no passwords, no mail content, addresses masked", flags: [] },
  "runtime-status": { usage: "runtime-status [--account <slug|address>]", description: "Show runtime policy and background sync state, per account", flags: ["account"] },
  sync: { usage: "sync [--folder <name>] [--limit <n>] [--full]", description: "Refresh the local index from Proton Bridge", flags: ["folder", "limit", "full", "no-attachment-text"] },
  "index-status": { usage: "index-status", description: "Show local index health and freshness", flags: [] },
  folders: { usage: "folders", description: "List available folders from Proton Bridge", flags: [] },
  "create-folder": { usage: "create-folder <path>", description: "Create a mailbox folder (e.g. Folders/Receipts)", flags: ["path"] },
  "rename-folder": { usage: "rename-folder <path> <newPath>", description: "Rename a folder (or use --to <newPath>)", flags: ["path", "to", "new-path"] },
  "delete-folder": { usage: "delete-folder <path> [--confirmed]", description: "Delete an empty folder", flags: ["path", "confirmed"] },
  "empty-folder": { usage: "empty-folder <folder> [--confirmed]", description: "Permanently empty a folder (--confirmed to execute)", flags: ["folder", "confirmed"] },
  labels: { usage: "labels [--limit <n>]", description: "List normalized labels from the local index", flags: ["limit"] },
  threads: { usage: "threads [query] [--label <name>] [--limit <n>] [--sync]", description: "List normalized threads from the local index", flags: ["sync", "folder", "limit", "label"] },
  brief: { usage: "brief [--account <a>] [--since <time>] [--limit <n>] [--sync] [--mark-seen] [--notify]", description: "What changed since the last brief: new mail, what waits for your reply, overdue replies, suspicious mail (--notify shows it as a system notification, --mark-seen moves the since mark)", flags: ["account", "since", "limit", "sync", "mark-seen", "notify"] },
  digest: { usage: "digest [--limit <n>] [--age-hours <n>] [--sync]", description: "Show inbox digest and top actionable threads", flags: ["sync", "limit", "age-hours"] },
  followups: { usage: "followups [--pending you|them|any] [--limit <n>] [--age-hours <n>] [--sync]", description: "Show follow-up candidates from the local index", flags: ["sync", "pending", "limit", "age-hours"] },
  emails: { usage: "emails [--folder <name>] [--limit <n>] [--offset <n>]", description: "List emails from a folder", flags: ["folder", "limit", "offset"] },
  attachments: { usage: "attachments <emailId>", description: "List attachments for one message", flags: [] },
  search: { usage: "search [query] [--live] [--sync] [filters]", description: "Search indexed mail (default) or live mail with --live", flags: SEARCH_FLAGS },
  read: { usage: "read <emailId>", description: "Read one email by composite email id", flags: [] },
  move: { usage: "move <emailId> <folder>", description: "Move an email to another folder (target folder as second argument or --folder)", flags: ["folder"] },
  archive: { usage: "archive <emailId>", description: "Archive an email", flags: [] },
  trash: { usage: "trash <emailId>", description: "Move an email to Trash", flags: [] },
  restore: { usage: "restore <emailId> [--folder <name>]", description: "Restore an email from Trash to Inbox (or --folder)", flags: ["folder"] },
  "mark-read": { usage: "mark-read <emailId> [--unread]", description: "Mark read (--unread to flip)", flags: ["unread"] },
  star: { usage: "star <emailId> [--unstar]", description: "Star an email (--unstar to flip)", flags: ["unstar"] },
  delete: { usage: "delete <emailId> [--confirmed]", description: "Permanently delete an email", flags: ["confirmed"] },
  batch: { usage: "batch <action> <emailId...> [--ids <a,b,c>] [--folder <name>] [--dry-run]", description: "Apply an action (mark_read|mark_unread|star|unstar|archive|trash|restore) to multiple emails; exits 1 if any item failed", flags: ["action", "ids", "folder", "dry-run"] },
  "bulk-delete": { usage: "bulk-delete (--from <v> | --subject <v> | --since <date> | --before <date>)... [--folder <name>] [--dry-run] [--permanent] [--max <n>] [--confirmed]", description: "Delete emails matching the filters (moves to Trash unless --permanent). At least one filter is required; use --dry-run first", flags: [...BULK_FILTER_FLAGS, "folder", "dry-run", "permanent", "max", "confirmed"] },
  "bulk-move": { usage: "bulk-move <folder> (--from <v> | --subject <v> | --since <date> | --before <date>)... [--folder <name>] [--dry-run] [--max <n>]", description: "Move emails matching the filters to a folder. At least one filter is required; use --dry-run first", flags: [...BULK_FILTER_FLAGS, "target-folder", "folder", "dry-run", "max"] },
  send: { usage: "send --to <addr> --subject <text> (--body <text> | stdin) [--cc <a>] [--bcc <a>] [--attach <file>]... [--html] [--dry-run] [--confirmed] [--undo-window <s>] [--wait]", description: "Send an email (--attach adds a file from disk, repeatable; needs PROTONMAIL_ALLOW_ATTACH_DIR)", flags: ["to", "cc", "bcc", "subject", ...BODY_FLAGS, "attach", "html", "dry-run", "confirmed", "undo-window", "wait"] },
  reply: { usage: "reply <emailId> (--body <text> | stdin) [--reply-all] [--attach <file>]... [--confirmed] [--undo-window <s>]", description: "Reply to an email (--attach adds a file from disk, repeatable)", flags: [...BODY_FLAGS, "reply-all", "all", "attach", "confirmed", "undo-window"] },
  forward: { usage: "forward <emailId> --to <addr> [--body <text> | stdin] [--attach <file>]... [--confirmed] [--undo-window <s>]", description: "Forward an email (--attach adds a file from disk, repeatable)", flags: ["to", ...BODY_FLAGS, "attach", "confirmed", "undo-window"] },
  "test-email": { usage: "test-email <addr> [--message <text>] [--confirmed]", description: "Send a test email to verify SMTP (--confirmed if required)", flags: ["to", "message", "confirmed"] },
  thread: { usage: "thread <threadId>", description: "Fetch a full thread by id", flags: ["id"] },
  "thread-brief": { usage: "thread-brief <threadId>", description: "Summarise a thread (latest in/out, next action)", flags: ["id"] },
  "thread-action": { usage: "thread-action <threadId> <action> [--folder <name>] [--unread-only] [--dry-run]", description: "Apply an action to all messages in a thread", flags: ["id", "action", "folder", "unread-only", "dry-run"] },
  actionable: { usage: "actionable [--limit <n>]", description: "List actionable threads", flags: ["limit"] },
  "document-threads": { usage: "document-threads [query] [--category <name>] [--limit <n>] [--sync]", description: "Find threads with important attachments", flags: ["category", "limit", "sync"] },
  "meeting-context": { usage: "meeting-context <person> [--domain <d>] [--limit <n>] [--sync]", description: "Prep context for a meeting", flags: ["person", "domain", "limit", "sync"] },
  stats: { usage: "stats", description: "Mailbox counts and analytics sample", flags: [] },
  analytics: { usage: "analytics", description: "Detailed mailbox analytics (top senders, busy hours)", flags: [] },
  "folder-stats": { usage: "folder-stats [folder]", description: "Live message stats for a folder", flags: ["folder"] },
  contacts: { usage: "contacts [--limit <n>]", description: "Contacts ranked by interaction volume", flags: ["limit"] },
  "volume-trends": { usage: "volume-trends [--days <n>]", description: "Daily message counts (default 30 days)", flags: ["days"] },
  watch: { usage: "watch [--folder <name>] [--timeout <s>]", description: "Wait for mailbox changes via IMAP IDLE", flags: ["folder", "timeout"] },
  "clear-cache": { usage: "clear-cache", description: "Clear in-memory MCP server caches", flags: [] },
  "get-logs": { usage: "get-logs [--limit <n>] [--offset <n>] [--level <level>]", description: "Return recent in-memory MCP server logs", flags: ["limit", "level", "offset"] },
  notify: { usage: "notify [--folder <name>] [--timeout <s>]", description: "Daemon: watch a folder and send a system notification on new mail, and when it cannot reach or log in to Bridge (once per problem, and when it recovers)", flags: ["folder", "timeout"] },
  drafts: { usage: "drafts [--sent]", description: "List local drafts", flags: ["sent"] },
  "remote-drafts": { usage: "remote-drafts [--limit <n>] [--offset <n>]", description: "List drafts in the Proton Drafts mailbox", flags: ["limit", "offset"] },
  "draft-create": { usage: "draft-create --subject <text> [--to <addr>] (--body <text> | stdin) [--cc <a>] [--bcc <a>] [--attach <file>]... [--confirmed]", description: "Create a draft (--attach adds a file from disk, repeatable)", flags: ["to", "cc", "bcc", "subject", ...BODY_FLAGS, ...DRAFT_ATTACH_FLAGS] },
  "draft-read": { usage: "draft-read <id>", description: "Read a saved draft", flags: ["id"] },
  "draft-update": { usage: "draft-update <id> [--subject <text>] [--body <text> | stdin] [--to <a>] [--cc <a>] [--bcc <a>] [--notes <text>] [--attach <file>]... [--confirmed]", description: "Update a draft (--attach adds files from disk to the draft's attachments)", flags: ["id", "to", "cc", "bcc", "subject", ...BODY_FLAGS, "notes", ...DRAFT_ATTACH_FLAGS] },
  "draft-reply": { usage: "draft-reply <emailId> (--body <text> | stdin) [--reply-all] [--attach <file>]... [--confirmed]", description: "Create a reply draft (--attach adds a file from disk, repeatable)", flags: ["id", ...BODY_FLAGS, "reply-all", "all", ...DRAFT_COPY_FLAGS, ...DRAFT_ATTACH_FLAGS] },
  "draft-forward": { usage: "draft-forward <emailId> --to <addr> [--body <text> | stdin] [--attach <file>]... [--confirmed]", description: "Create a forward draft (--attach adds a file from disk, repeatable)", flags: ["id", "to", ...BODY_FLAGS, ...DRAFT_COPY_FLAGS, ...DRAFT_ATTACH_FLAGS] },
  "draft-sync": { usage: "draft-sync <id>", description: "Sync a local draft to the Proton Drafts mailbox", flags: ["id"] },
  "draft-send": { usage: "draft-send <id> [--args '{...}']", description: "Send a saved draft (dryRun etc. via --args)", flags: ["id", "args", "args-file"] },
  "draft-delete": { usage: "draft-delete <id>", description: "Delete a saved draft", flags: ["id"] },
  "draft-thread-reply": { usage: "draft-thread-reply <threadId> (--body <text> | stdin) [--reply-all] [--attach <file>]... [--confirmed]", description: "Create a reply draft for a thread (--attach adds a file from disk, repeatable)", flags: ["id", ...BODY_FLAGS, "reply-all", "all", ...DRAFT_COPY_FLAGS, ...DRAFT_ATTACH_FLAGS] },
  "grant-create": { usage: "grant-create --tools <a,b> --recipients <addr|@domain,...> --expires <30m|12h|7d|ISO> [--uses <n>] [--note <text>] [--account <slug|address>]", description: `Give the assistant a narrow, expiring permission to send (tools: ${GRANTABLE_TOOLS.join(", ")}; every To/Cc/Bcc must match; at most ${MAX_GRANT_USES} uses and ${MAX_GRANT_DAYS} days; an --expires date or time without a UTC offset is local time, and a bare date ends the grant as that day starts). Honoured only by a server started with PROTONMAIL_DELEGATION=on`, flags: ["tools", "recipients", "expires", "uses", "note", "account"] },
  "grant-list": { usage: "grant-list [--all] [--account <slug|address>]", description: "List the delegation grants in force (--all also shows used up, expired and revoked ones)", flags: ["all", "account"] },
  "grant-revoke": { usage: "grant-revoke <id> [--account <slug|address>]", description: "Revoke a delegation grant at once", flags: ["account"] },
  tools: { usage: "tools", description: "List every MCP tool exposed by the server", flags: [] },
  tool: { usage: "tool <name> [--args '{...}' | --args-file <path>]", description: "Call any MCP tool with JSON arguments", flags: ["args", "args-file"] },
};

const GLOBAL_FLAGS = ["json", "help", "version", "v"];

function specForCommand(command: string): CommandSpec | undefined {
  const spec = COMMAND_SPECS[command];
  if (spec) return spec;
  const entry = TOOL_ONLY_COMMANDS.find((candidate) => candidate.command === command);
  if (!entry) return undefined;
  const positionals = entry.positionals.map((field) => ` <${field}>`).join("");
  const fileFlag = entry.fileField || entry.fileFieldBase64 ? ["file"] : [];
  return {
    usage: `${entry.command}${positionals}${fileFlag.length ? " --file <path>" : ""} [--args '{...}' | --args-file <path>]`,
    description: `${entry.help} (MCP tool ${entry.tool})`,
    flags: ["args", "args-file", ...fileFlag, ...(entry.valueFlags ?? []), ...(entry.boolFlags ?? [])],
  };
}

// Tab completion for the commands and flags above. The scripts are generated from the same tables the parser and
// `--help` use, so they cannot drift from what the CLI accepts.
export const COMPLETION_SHELLS = ["zsh", "bash", "fish"] as const;
const CLI_BINARIES = ["proton-mail-bridge-client", "proton-mail-bridge"];

export function completionCommands(): Array<{ name: string; description: string; flags: string[] }> {
  const names = [...new Set([...Object.keys(COMMAND_SPECS), ...TOOL_ONLY_COMMANDS.map((entry) => entry.command)])].sort();
  return names.flatMap((name) => {
    const spec = specForCommand(name);
    if (!spec) return [];
    const description = spec.description.replace(/\s*\(MCP tool [a-z_]+\)\s*$/, "").replace(/\s+/g, " ").trim();
    return [{ name, description, flags: [...new Set([...spec.flags, "json", "help"])].sort() }];
  });
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function completionScript(shell: string): string {
  const commands = completionCommands();
  if (shell === "bash") {
    const cases = commands
      .map((command) => `    ${command.name}) COMPREPLY=( $(compgen -W ${shellQuote(command.flags.map((flag) => `--${flag}`).join(" "))} -- "$cur") ) ;;`)
      .join("\n");
    return [
      "# bash completion for proton-mail-bridge-client. Load it with:",
      "#   source <(proton-mail-bridge-client completion bash)",
      "_proton_mail_bridge_client() {",
      '  local cur="${COMP_WORDS[COMP_CWORD]}"',
      "  if [ \"$COMP_CWORD\" -eq 1 ]; then",
      `    COMPREPLY=( $(compgen -W ${shellQuote(commands.map((command) => command.name).join(" "))} -- "$cur") )`,
      "    return",
      "  fi",
      '  case "${COMP_WORDS[1]}" in',
      cases,
      "  esac",
      "}",
      ...CLI_BINARIES.map((binary) => `complete -F _proton_mail_bridge_client ${binary}`),
      "",
    ].join("\n");
  }
  if (shell === "zsh") {
    const list = commands.map((command) => `    ${shellQuote(`${command.name}:${command.description.replace(/:/g, " -")}`)}`).join("\n");
    const cases = commands
      .map((command) => `    ${command.name}) _arguments ${command.flags.map((flag) => shellQuote(`--${flag}`)).join(" ")} ;;`)
      .join("\n");
    return [
      `#compdef ${CLI_BINARIES.join(" ")}`,
      "# zsh completion for proton-mail-bridge-client. Load it with:",
      "#   source <(proton-mail-bridge-client completion zsh)   (after compinit)",
      "_proton_mail_bridge_client() {",
      "  local -a commands",
      "  commands=(",
      list,
      "  )",
      "  if (( CURRENT == 2 )); then",
      "    _describe -t commands 'command' commands",
      "    return",
      "  fi",
      '  case "$words[2]" in',
      cases,
      "  esac",
      "}",
      `compdef _proton_mail_bridge_client ${CLI_BINARIES.join(" ")}`,
      "",
    ].join("\n");
  }
  if (shell === "fish") {
    const lines: string[] = [];
    for (const binary of CLI_BINARIES) {
      lines.push(`complete -c ${binary} -f`);
      for (const command of commands) {
        lines.push(`complete -c ${binary} -n '__fish_use_subcommand' -a ${command.name} -d ${shellQuote(command.description)}`);
        for (const flag of command.flags) {
          lines.push(`complete -c ${binary} -n '__fish_seen_subcommand_from ${command.name}' -l ${flag}`);
        }
      }
    }
    return ["# fish completion for proton-mail-bridge-client. Load it with:", "#   proton-mail-bridge-client completion fish | source", ...lines, ""].join("\n");
  }
  throw new CliUsageError(`completion needs a shell: ${COMPLETION_SHELLS.join(", ")}.`);
}

export function commandHelpText(command: string): string | undefined {
  const spec = specForCommand(command);
  if (!spec) return undefined;
  const flags = [...new Set([...spec.flags, ...GLOBAL_FLAGS.filter((flag) => flag !== "v")])];
  return [
    `Usage: proton-mail-bridge ${spec.usage}`,
    "",
    spec.description,
    "",
    `Options: ${flags.map((flag) => `--${flag}`).join(" ")}`,
    "",
    "A value that starts with -- must be written --flag=value (or placed after a bare --).",
    "",
  ].join("\n");
}

// Rejects any flag the command does not read, instead of silently dropping it (a mistyped
// filter on a bulk command would otherwise widen what the command matches).
function assertKnownFlags(parsed: ParsedCliArgs): void {
  const spec = specForCommand(parsed.command);
  if (!spec) return;
  const allowed = new Set([...GLOBAL_FLAGS, ...spec.flags]);
  const unknown = [...Object.keys(parsed.flags), ...Object.keys(parsed.lists ?? {})].filter((flag) => !allowed.has(flag));
  if (unknown.length === 0) return;
  const valid = [...allowed].filter((flag) => flag !== "v").map((flag) => `--${flag}`).join(", ");
  throw new CliUsageError(
    `Unknown flag ${unknown.map((flag) => `--${flag}`).join(", ")} for ${parsed.command}. Valid flags: ${valid}. Run "${parsed.command} --help" for usage.`,
  );
}

const SINGLE_ARGUMENT = new Set([
  "help", "completion", "create-folder", "delete-folder", "empty-folder", "attachments", "read", "archive", "trash",
  "restore", "mark-read", "star", "delete", "bulk-move", "reply", "forward", "test-email", "thread", "thread-brief",
  "meeting-context", "folder-stats", "draft-read", "draft-update", "draft-reply", "draft-forward", "draft-sync",
  "draft-send", "draft-delete", "draft-thread-reply", "grant-revoke", "tool",
]);

function validateArguments({ command, positionals, flags }: ParsedCliArgs): void {
  if (!["search", "threads", "document-threads", "batch"].includes(command)) {
    const max = SINGLE_ARGUMENT.has(command) ? 1 : ["move", "rename-folder", "thread-action"].includes(command) ? 2
      : TOOL_ONLY_COMMANDS.find((entry) => entry.command === command)?.positionals.length ?? 0;
    if (positionals.length > max) throw new CliUsageError(`Unexpected argument for ${command}. Run "${command} --help" for usage.`);
  }
  const bulk = command === "bulk-delete" || command === "bulk-move";
  if (bulk) {
    requireBulkFilter(command, BULK_FILTER_FLAGS.map((key) => getStringFlag(flags, key)));
  }
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value !== "string" || value.trim()) continue;
    if (["body", "notes", "cc", "bcc"].includes(key) || (key === "subject" && !bulk && command !== "search")) continue;
    throw new CliUsageError(`--${key} needs a non-empty value.`);
  }
  if (flags.args && flags["args-file"]) throw new CliUsageError("Choose either --args or --args-file.");
}

function isTruthyFlag(value: string | boolean | undefined): boolean {
  if (value === true) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  return ["1", "true", "yes", "y"].includes(value.trim().toLowerCase());
}

// --attach <path> (repeatable) as the attachmentPaths of the tool call. A path is taken from where the command was run, then made
// absolute, so the server (which may run elsewhere) is told the file the user meant; it still only reads inside PROTONMAIL_ALLOW_ATTACH_DIR.
function attachmentPathsFlag(parsed: ParsedCliArgs): string[] | undefined {
  const paths = parsed.lists?.attach;
  return paths && paths.length > 0 ? paths.map((path) => resolvePath(path)) : undefined;
}

function getStringFlag(flags: CliFlags, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// Strict: digits only ("5x", "1.5", "-1" and "" are rejected rather than read as 5, 1, ...).
function parseIntegerFlag(flags: CliFlags, key: string, minimum: number, requirement: string): number | undefined {
  const value = flags[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new CliUsageError(`--${key} requires a value (${requirement}).`);
  }
  const trimmed = value.trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new CliUsageError(`--${key} must be ${requirement}, got "${value}".`);
  }
  return parsed;
}

function getNumberFlag(flags: CliFlags, key: string, fallback: number): number {
  return parseIntegerFlag(flags, key, 1, "a positive integer") ?? fallback;
}

// Same as getNumberFlag but for flags like --offset where 0 is the
// documented default and a legitimate explicit value ("start from the
// beginning"), not an error — only negative/non-integer values are invalid.
function getOffsetFlag(flags: CliFlags, key: string, fallback: number): number {
  return parseIntegerFlag(flags, key, 0, "a non-negative integer") ?? fallback;
}

// Free text (bodies, notes): returned exactly as given, so leading indentation survives.
// A blank value counts as absent, like getStringFlag.
function getTextFlag(flags: CliFlags, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

// A piped body: one trailing newline is the shell's, everything else is the author's. An
// all-whitespace stdin counts as no body.
async function readStdinBody(): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  return text.trim() ? text.replace(/\r?\n$/, "") : undefined;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function tableEmails(emails: EmailSummary[]): string {
  if (emails.length === 0) {
    return "No results.\n";
  }

  return [
    "Results:",
    ...emails.map((email, index) => {
      const from = Array.isArray(email.from)
        ? (email.from as Array<{ address?: string; name?: string }>).map((entry) => entry.address || entry.name || "").filter(Boolean).join(", ")
        : "";
      return `${index + 1}. ${email.id} | ${email.subject || "(no subject)"} | ${from} | ${email.date || email.internalDate || ""}`;
    }),
  ].join("\n") + "\n";
}

function summarizeThreadList(value: Record<string, unknown>): string {
  const threads = Array.isArray(value.threads) ? value.threads as Array<Record<string, unknown>> : [];
  if (threads.length === 0) {
    return "No threads.\n";
  }

  return [
    `Threads: ${value.total ?? value.totalThreads ?? threads.length}`,
    ...threads.map((thread, index) => {
      const subject = String(thread.subject || "(no subject)");
      const count = thread.messageCount ?? "?";
      const pending = thread.pendingOn ? ` | pending: ${thread.pendingOn}` : "";
      const latest = thread.latestDate ? ` | ${thread.latestDate}` : "";
      return `${index + 1}. ${thread.id} | ${subject} | messages: ${count}${pending}${latest}`;
    }),
  ].join("\n") + "\n";
}

function printToolCallResult(result: Record<string, unknown>, wantJson: boolean): void {
  if (wantJson) {
    process.stdout.write(json(result));
    return;
  }

  if (typeof result.structuredContent === "object" && result.structuredContent) {
    process.stdout.write(`${JSON.stringify(result.structuredContent, null, 2)}\n`);
    return;
  }

  const content = Array.isArray(result.content) ? result.content : [];
  if (content.length === 0) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  const rendered = content
    .map((entry) => {
      if (!entry || typeof entry !== "object") {
        return String(entry);
      }
      if ("type" in entry && entry.type === "text" && "text" in entry) {
        return String(entry.text);
      }
      if ("type" in entry && entry.type === "resource" && "resource" in entry) {
        const resource = entry.resource;
        if (resource && typeof resource === "object") {
          if ("text" in resource) {
            return String(resource.text);
          }
          if ("blob" in resource) {
            return `[resource blob] ${String(resource.uri ?? "")}`;
          }
        }
      }
      if ("type" in entry && entry.type === "resource_link") {
        return `${String(entry.title || entry.name || entry.uri || "resource")} -> ${String(entry.uri || "")}`;
      }
      return JSON.stringify(entry, null, 2);
    })
    .filter(Boolean)
    .join("\n\n");

  process.stdout.write(`${rendered}\n`);
}

// Tools whose result reports per-item failures: the call still returns a full JSON result,
// but a run where any item failed must not look like success to a script.
const ITEM_RESULT_TOOLS = new Set([
  "batch_email_action", "bulk_delete", "bulk_move", "bulk_update_flags", "bulk_update_labels", "apply_thread_action",
]);

/** Why a single mutation left the mail as it was, when the result says so without being an error. */
export function mutationShortfall(data: Record<string, unknown>): string | undefined {
  if (data.alreadyInTarget === true) return typeof data.note === "string" ? data.note : "already in the target folder; nothing was moved";
  if (Array.isArray(data.notApplied) && data.notApplied.length > 0) return `the server did not change ${data.notApplied.join(", ")}`;
  return undefined;
}

// 1 for an error result, a failed item in a batch/bulk run, or a failed health check
// (get_connection_status / run_doctor report smtp.ok / imap.ok); 0 otherwise. The printed
// JSON is never altered by this.
export function toolResultExitCode(toolName: string, result: Record<string, unknown>): number {
  if (result.isError === true) return 1;
  const data = result.structuredContent;
  if (!data || typeof data !== "object") return 0;
  const record = data as Record<string, unknown>;
  if (mutationShortfall(record)) return 1;
  if (ITEM_RESULT_TOOLS.has(toolName)) {
    if ([record.failed, record.notFound].some((count) => typeof count === "number" && count > 0)) return 1;
    const items = Array.isArray(record.results) ? (record.results as Array<Record<string, unknown>>) : [];
    if (items.some((item) => item?.ok === false || mutationShortfall({ notApplied: item?.notApplied }))) return 1;
  }
  if (toolName === "get_connection_status" || toolName === "run_doctor") {
    for (const side of [record.smtp, record.imap]) {
      if (side && typeof side === "object" && (side as Record<string, unknown>).ok === false) return 1;
    }
  }
  return 0;
}

// Tool profiles (PROTONMAIL_TOOLSET, PROTONMAIL_TOOL_TIER) are for MCP clients. The CLI's own server always uses the full
// toolset, so a profile set in the shell for Claude Desktop does not make CLI commands fail.
export function cliServerEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    PROTONMAIL_TOOLSET: "full",
    PROTONMAIL_TOOL_TIER: "full",
    // The CLI reports a failed tool on stderr with its own exit codes; MCP clients get an isError result instead.
    PROTONMAIL_TOOL_ERRORS: "protocol",
  };
}

async function withMcpClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliEntryPath()],
    env: cliServerEnv(),
    stderr: "ignore",
  });

  const client = new Client(
    {
      name: "proton-mail-bridge-cli",
      version: await getPkgVersion(),
    },
    {
      capabilities: {},
    },
  );

  const callTool = client.callTool.bind(client);
  client.callTool = (async (params: Parameters<typeof callTool>[0], ...rest: unknown[]) => {
    const result = await (callTool as (...args: unknown[]) => Promise<Record<string, unknown>>)(params, ...rest);
    if (toolResultExitCode(params.name, result) !== 0) process.exitCode = 1;
    return result;
  }) as typeof client.callTool;

  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    await Promise.allSettled([client.close(), transport.close()]);
  }
}

async function parseToolArgs(parsed: ParsedCliArgs): Promise<Record<string, unknown> | undefined> {
  const inline = getStringFlag(parsed.flags, "args");
  const file = getStringFlag(parsed.flags, "args-file");
  if (!inline && !file) return undefined;
  const raw = file ? await readFile(file, "utf8") : inline;
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // The parser diagnostic can include parts of the message.
    }
  }
  throw new CliUsageError(`${file ? "--args-file" : "--args"} must contain a JSON object.`);
}

function summarizeDigest(value: Record<string, unknown>): string {
  const counts = (value.counts && typeof value.counts === "object") ? value.counts as Record<string, unknown> : {};
  const topThreads = Array.isArray(value.topThreads) ? value.topThreads as Array<Record<string, unknown>> : [];
  const stale = Array.isArray(value.staleAwaitingYou) ? value.staleAwaitingYou as Array<Record<string, unknown>> : [];

  return [
    "Inbox digest",
    `Total threads: ${counts.totalThreads ?? 0}`,
    `Unread threads: ${counts.unreadThreads ?? 0}`,
    `Pending on you: ${counts.pendingOnYou ?? 0}`,
    `Pending on them: ${counts.pendingOnThem ?? 0}`,
    `Stale awaiting you: ${counts.staleAwaitingYou ?? 0}`,
    "",
    "Top threads:",
    ...(topThreads.length > 0
      ? topThreads.map((thread, index) => `${index + 1}. ${thread.subject || "(no subject)"} | ${thread.latestDate || ""}`)
      : ["None"]),
    "",
    "Stale awaiting you:",
    ...(stale.length > 0
      ? stale.map((thread, index) => `${index + 1}. ${thread.subject || "(no subject)"} | ${thread.latestDate || ""}`)
      : ["None"]),
  ].join("\n") + "\n";
}

// The same restriction server start applies: the commands that run in this process write mail data there too.
async function secureDataDir(config: ProtonMailConfig): Promise<void> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700).catch(() => {});
}

async function withServices<T>(run: (context: ReturnType<typeof createServer> & { config: ProtonMailConfig }) => Promise<T>): Promise<T> {
  const config = buildConfigFromEnv();
  await secureDataDir(config);
  const services = createServer(config, { startBackgroundSync: false });

  try {
    return await run({ config, ...services });
  } finally {
    for (const bundle of services.accountManager.all()) {
      bundle.backgroundSyncService.stop();
      await Promise.allSettled([bundle.imapService.disconnect(), bundle.smtpService.close()]);
    }
  }
}

// --account picks one account (slug or address); without it, every configured account.
function selectAccountBundles(accountManager: ReturnType<typeof createServer>["accountManager"], parsed: ParsedCliArgs) {
  const wanted = getStringFlag(parsed.flags, "account");
  if (!wanted) return accountManager.all();
  const bundle = accountManager.byAddress(wanted) ?? accountManager.all().find((entry) => entry.account.slug === wanted);
  if (!bundle) {
    throw new CliUsageError(`Unknown account "${wanted}". Configured: ${accountManager.all().map((entry) => entry.account.slug).join(", ")}`);
  }
  return [bundle];
}

export async function syncIndex(context: ReturnType<typeof createServer>, input: {
  folder?: string;
  full?: boolean;
  limitPerFolder?: number;
  includeAttachmentText?: boolean;
}) {
  const snapshot = await context.imapService.collectEmailsForIndex({
    ...input,
    checkpoints: await context.localIndexService.getSyncCheckpointMap(),
  });
  const index = await context.localIndexService.recordSnapshot({
    folders: snapshot.folders,
    // The listing is the whole one, so folders deleted on the server leave the index.
    folderListComplete: true,
    emails: snapshot.emails,
    syncedAt: snapshot.syncedAt,
    folderStats: snapshot.folderStats,
  });

  return {
    syncedAt: snapshot.syncedAt,
    full: Boolean(input.full),
    folders: snapshot.folderStats,
    cachedMessages: snapshot.emails.length,
    index,
    complete: snapshot.complete,
    ...(snapshot.failedFolders.length > 0 ? { failedFolders: snapshot.failedFolders } : {}),
    ...(snapshot.skippedFolders.length > 0 ? { skippedFolders: snapshot.skippedFolders } : {}),
  };
}

function renderStatus(status: Record<string, unknown>): string {
  const lines = [
    "Proton Mail Bridge status",
    `Version: ${status.version || "unknown"} (${status.entrypoint || "unknown entrypoint"})`,
    `Account: ${status.account || "unknown"}`,
    `IMAP: ${status.imapHost}:${status.imapPort} (TLS: ${status.imapTlsMode})`,
    `SMTP: ${status.smtpHost}:${status.smtpPort} (TLS: ${status.smtpTlsMode})`,
  ];

  const index = status.index as Record<string, unknown> | undefined;
  if (index) {
    lines.push(`Index path: ${index.path || "unknown"}`);
    lines.push(`Indexed messages: ${index.dedupedMessageCount || 0}`);
    lines.push(`Index updated: ${index.updatedAt || "never"}`);
  }

  const claude = status.claudeDesktop as Record<string, unknown> | undefined;
  if (claude) {
    lines.push(`Claude Desktop installed: ${claude.installed ? "yes" : "no"}`);
    if (claude.runtimeDir) {
      lines.push(`Claude runtime: ${String(claude.runtimeDir)}`);
    }
  }

  const drive = status.protonDriveMcp as DriveMcpCheck | undefined;
  if (drive) lines.push(driveMcpLine(drive));

  return `${lines.join("\n")}\n`;
}

function buildSearchFilters(parsed: ParsedCliArgs): SearchEmailsInput {
  return {
    query: parsed.positionals.join(" ") || undefined,
    folder: getStringFlag(parsed.flags, "folder"),
    label: getStringFlag(parsed.flags, "label"),
    from: getStringFlag(parsed.flags, "from"),
    to: getStringFlag(parsed.flags, "to"),
    subject: getStringFlag(parsed.flags, "subject"),
    senderDomain: getStringFlag(parsed.flags, "domain"),
    dateFrom: getStringFlag(parsed.flags, "dateFrom"),
    dateTo: getStringFlag(parsed.flags, "dateTo"),
    limit: getNumberFlag(parsed.flags, "limit", 25),
    isRead: isTruthyFlag(parsed.flags.read) ? true : isTruthyFlag(parsed.flags.unread) ? false : undefined,
    isStarred: isTruthyFlag(parsed.flags.starred) ? true : isTruthyFlag(parsed.flags.unstarred) ? false : undefined,
  };
}

async function runStatus(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ config, localIndexService, backgroundSyncService }) => {
    const [index, claudeDesktop, protonDriveMcp] = await Promise.all([
      localIndexService.getStatus(),
      getClaudeDesktopInstallStatus(),
      detectDriveMcp(),
    ]);

    const result = {
      version: await getPkgVersion(),
      entrypoint: cliEntryPath(),
      account: config.smtp.username,
      imapHost: config.imap.host,
      imapPort: config.imap.port,
      smtpHost: config.smtp.host,
      smtpPort: config.smtp.port,
      imapTlsMode: tlsModeFor(config.imap.host, config.runtime),
      smtpTlsMode: tlsModeFor(config.smtp.host, config.runtime),
      runtime: sanitizeRuntimeConfig(config.runtime),
      index,
      backgroundSync: backgroundSyncService.getStatus(),
      claudeDesktop,
      protonDriveMcp,
    };

    process.stdout.write(wantJson ? json(result) : renderStatus(result));
  });
}

// Same classification as the run_doctor tool, so the CLI explains a failure instead of printing the raw error.
export function diagnoseConnectionFailure(reason: unknown): { cause: string; suggestion: string } | undefined {
  if (isLikelyAuthenticationError(reason)) {
    return {
      cause: "authentication_failed",
      suggestion: "PROTONMAIL_PASSWORD must be the Bridge password (Bridge app -> account -> Mailbox details), not your Proton account password.",
    };
  }
  if (isLikelyCertificateError(reason)) {
    return { cause: "certificate_untrusted", suggestion: CERTIFICATE_HINT };
  }
  if (isLikelyTlsMismatchError(reason)) {
    return {
      cause: "tls_mismatch",
      suggestion: "TLS handshake failed: PROTONMAIL_IMAP_SECURE / PROTONMAIL_SMTP_SECURE probably does not match the connection mode of that port in Bridge (implicit TLS vs STARTTLS).",
    };
  }
  if (isLikelyConnectionError(reason)) {
    return { cause: "bridge_unreachable", suggestion: "Bridge is not reachable: check that it is running and that the host and ports match Bridge's Mailbox details." };
  }
  return undefined;
}

async function runDoctor(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ config, accountManager }) => {
    const bundles = selectAccountBundles(accountManager, parsed);
    const checked = await Promise.all(
      bundles.map(async (bundle) => {
        let imapOk = false;
        let smtpOk = false;
        let folderCount = 0;
        let error: string | undefined;
        let diagnosis: ReturnType<typeof diagnoseConnectionFailure>;
        try {
          await bundle.imapService.ping();
          imapOk = true;
          folderCount = (await bundle.imapService.getFolders(true)).length;
          await bundle.smtpService.verifyConnection();
          smtpOk = true;
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          diagnosis = diagnoseConnectionFailure(err);
        }
        return {
          slug: bundle.account.slug,
          account: bundle.config.smtp.username,
          ok: imapOk && smtpOk,
          ...(bridgeVersionNote(bundle.imapService.getServerInfo()) ? { bridgeNote: bridgeVersionNote(bundle.imapService.getServerInfo()) } : {}),
          imapOk,
          smtpOk,
          imapTlsMode: tlsModeFor(bundle.config.imap.host, bundle.config.runtime),
          smtpTlsMode: tlsModeFor(bundle.config.smtp.host, bundle.config.runtime),
          folderCount,
          indexUpdatedAt: (await bundle.localIndexService.getStatus()).updatedAt,
          error,
          ...(diagnosis ? { cause: diagnosis.cause, suggestion: diagnosis.suggestion } : {}),
        };
      }),
    );
    const claudeDesktop = await getClaudeDesktopInstallStatus();
    const { slug: _slug, ...firstFields } = checked[0];

    const result = {
      // A stale/orphaned install elsewhere on disk (wrong path, old
      // version) looks identical to a fresh one on every other field
      // above — this is the field that actually distinguishes them.
      version: await getPkgVersion(),
      entrypoint: cliEntryPath(),
      ...firstFields,
      // Top-level fields describe the first account shown; ok covers all of them.
      ok: checked.every((entry) => entry.ok),
      claudeDesktopInstalled: claudeDesktop.installed,
      downloadFolder: await describeDownloadFolder(config),
      // Offline guess from config files; "not found" never means absent.
      protonDriveMcp: await detectDriveMcp(),
      ...(isTruthyFlag(parsed.flags["check-updates"]) ? { update: await checkForUpdate(await getPkgVersion()) } : {}),
      ...(checked.length > 1 ? { accounts: checked } : {}),
    };

    process.stdout.write(wantJson ? json(result) : `${result.ok ? "Doctor OK" : "Doctor failed"}\n${json(result)}`);
    if (!result.ok) process.exitCode = 1;
  });
}

async function runConnectionStatus(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ config, smtpService, imapService }) => {
    let imapOk = false;
    let smtpOk = false;
    let error: string | undefined;
    try {
      await imapService.ping();
      imapOk = true;
      await smtpService.verifyConnection();
      smtpOk = true;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const result = {
      account: config.smtp.username,
      imap: {
        host: config.imap.host,
        port: config.imap.port,
        ok: imapOk,
        tlsMode: tlsModeFor(config.imap.host, config.runtime),
      },
      smtp: {
        host: config.smtp.host,
        port: config.smtp.port,
        ok: smtpOk,
        tlsMode: tlsModeFor(config.smtp.host, config.runtime),
      },
      idle: imapService.getIdleStatus(),
      error,
    };

    process.stdout.write(wantJson ? json(result) : `${JSON.stringify(result, null, 2)}\n`);
    if (!(imapOk && smtpOk)) process.exitCode = 1;
  });
}

// a***@example.com: enough to tell accounts apart in a bug report, not enough to identify the person.
export function maskAddress(address: string): string {
  const at = address.lastIndexOf("@");
  return at <= 0 ? "***" : `${address[0]}***${address.slice(at)}`;
}

// The runtime settings for a bug report: folder lists become a count, and the home directory is written as ~.
export function reportRuntime(runtime: ProtonMailConfig["runtime"], home = homedir()): Record<string, unknown> {
  const sanitized = sanitizeRuntimeConfig(runtime) as Record<string, unknown>;
  const folders = typeof sanitized.autoSyncFolder === "string" ? sanitized.autoSyncFolder.split(",").filter((entry) => entry.trim()).length : undefined;
  const download = typeof sanitized.allowFileDownloadDir === "string" ? sanitized.allowFileDownloadDir : undefined;
  const attach = typeof sanitized.allowAttachDir === "string" ? sanitized.allowAttachDir : undefined;
  return {
    ...sanitized,
    autoSyncFolder: folders === undefined ? undefined : `${folders} folder${folders === 1 ? "" : "s"}`,
    allowAttachDir: attach ? (home && attach.startsWith(home) ? `~${attach.slice(home.length)}` : attach) : sanitized.allowAttachDir,
    allowFileDownloadDir: download ? (home && download.startsWith(home) ? `~${download.slice(home.length)}` : download) : sanitized.allowFileDownloadDir,
  };
}

async function runReport(): Promise<void> {
  await withServices(async ({ config, accountManager }) => {
    const accounts = await Promise.all(
      accountManager.all().map(async (bundle) => {
        let imap = "ok";
        let folderCount: number | undefined;
        try {
          await bundle.imapService.ping();
          folderCount = (await bundle.imapService.getFolders(true)).length;
        } catch (error) {
          imap = diagnoseConnectionFailure(error)?.cause ?? "failed";
        }
        let smtp = "ok";
        try {
          await bundle.smtpService.verifyConnection();
        } catch (error) {
          smtp = diagnoseConnectionFailure(error)?.cause ?? "failed";
        }
        const index = await bundle.localIndexService.getStatus();
        return {
          account: maskAddress(bundle.account.address),
          imap: { host: bundle.config.imap.host, port: bundle.config.imap.port, secure: bundle.config.imap.secure, check: imap },
          smtp: {
            host: bundle.config.smtp.host,
            port: bundle.config.smtp.port,
            configuredSecure: bundle.config.smtp.secure,
            secureInUse: bundle.smtpService.effectiveSecure,
            userSet: bundle.config.smtp.secureExplicit === true,
            check: smtp,
          },
          bridge: { ...bundle.imapService.getServerInfo(), note: bridgeVersionNote(bundle.imapService.getServerInfo()) },
          folderCount,
          index: { storedMessageCount: index.storedMessageCount, updatedAt: index.updatedAt, isStale: index.isStale },
          // Folder names can be as private as an address: only how many are synced.
          backgroundSync: { syncedFolderCount: bundle.imapService.getSyncFolderList().length, full: bundle.backgroundSyncService.getStatus().full },
        };
      }),
    );
    const claudeDesktop = await getClaudeDesktopInstallStatus();
    process.stdout.write(
      json({
        version: await getPkgVersion(),
        node: process.version,
        platform: `${process.platform} ${process.arch} ${osRelease()}`,
        claudeDesktopInstalled: claudeDesktop.installed,
        runtime: reportRuntime(config.runtime),
        accounts,
      }),
    );
  });
}

async function runRuntimeStatus(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ accountManager }) => {
    const bundles = selectAccountBundles(accountManager, parsed);
    const perAccount = await Promise.all(
      bundles.map(async (bundle) => ({
        slug: bundle.account.slug,
        account: bundle.config.smtp.username,
        runtime: sanitizeRuntimeConfig(bundle.config.runtime),
        backgroundSync: bundle.backgroundSyncService.getStatus(),
        health: healthProblems(bundle.backgroundSyncService.getStatus(), await bundle.localIndexService.getStatus()),
        localIndex: await bundle.localIndexService.getStatus(),
        drafts: {
          total: (await bundle.draftStore.listDrafts(true)).length,
          active: (await bundle.draftStore.listDrafts(false)).length,
        },
      })),
    );
    const { slug: _slug, ...firstFields } = perAccount[0];
    const result = {
      ...firstFields,
      ...(perAccount.length > 1 ? { accounts: perAccount } : {}),
    };
    process.stdout.write(wantJson ? json(result) : `${JSON.stringify(result, null, 2)}\n`);
  });
}

async function runSync(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async (context) => {
    const result = await syncIndex(context, {
      folder: getStringFlag(parsed.flags, "folder"),
      full: isTruthyFlag(parsed.flags.full),
      limitPerFolder: getNumberFlag(parsed.flags, "limit", 100),
      includeAttachmentText: !isTruthyFlag(parsed.flags["no-attachment-text"]),
    });
    process.stdout.write(wantJson ? json(result) : `${JSON.stringify(result, null, 2)}\n`);
    if (!result.complete) process.exitCode = 1;
  });
}

async function runIndexStatus(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ localIndexService }) => {
    const result = await localIndexService.getStatus();
    if (wantJson) {
      process.stdout.write(json(result));
      return;
    }
    process.stdout.write(
      [
        "Index status",
        `Path: ${result.path}`,
        `Updated: ${result.updatedAt || "never"}`,
        `Messages: ${result.dedupedMessageCount}`,
        `Threads: ${result.threadCount}`,
        `Labels: ${result.labelCount}`,
        `Stale: ${result.isStale ? "yes" : "no"}`,
      ].join("\n") + "\n",
    );
  });
}

async function runFolders(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ imapService }) => {
    const folders = await imapService.getFolders(true);
    process.stdout.write(wantJson ? json(folders) : `${JSON.stringify(folders, null, 2)}\n`);
  });
}

async function runLabels(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ localIndexService }) => {
    const result = await localIndexService.getLabels(getNumberFlag(parsed.flags, "limit", 100));
    if (wantJson) {
      process.stdout.write(json(result));
      return;
    }
    process.stdout.write(
      result.length === 0
        ? "No labels.\n"
        : result.map((label, index) => `${index + 1}. ${label.name} | ${label.type} | messages: ${label.messageCount}`).join("\n") + "\n",
    );
  });
}

async function runThreads(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  const syncBefore = isTruthyFlag(parsed.flags.sync);
  await withServices(async (context) => {
    if (syncBefore) {
      await syncIndex(context, {
        folder: getStringFlag(parsed.flags, "folder"),
        limitPerFolder: Math.max(getNumberFlag(parsed.flags, "limit", 25), 100),
        includeAttachmentText: true,
      });
    }
    const result = await context.localIndexService.getThreads({
      query: parsed.positionals.join(" ") || undefined,
      label: getStringFlag(parsed.flags, "label"),
      limit: getNumberFlag(parsed.flags, "limit", 25),
    });
    process.stdout.write(wantJson ? json(result) : summarizeThreadList(result as Record<string, unknown>));
  });
}

async function runDigest(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  const syncBefore = isTruthyFlag(parsed.flags.sync);
  await withServices(async (context) => {
    if (syncBefore) {
      await syncIndex(context, { folder: "INBOX", limitPerFolder: 100, includeAttachmentText: true });
    }
    const result = await context.localIndexService.getInboxDigest({
      limit: getNumberFlag(parsed.flags, "limit", 10),
      minAgeHours: getNumberFlag(parsed.flags, "age-hours", 24),
    });
    process.stdout.write(wantJson ? json(result) : summarizeDigest(result as Record<string, unknown>));
  });
}

async function runFollowups(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  const syncBefore = isTruthyFlag(parsed.flags.sync);
  await withServices(async (context) => {
    if (syncBefore) {
      await syncIndex(context, { folder: "INBOX", limitPerFolder: 100, includeAttachmentText: true });
    }
    const pendingOnRaw = getStringFlag(parsed.flags, "pending");
    const pendingOn =
      pendingOnRaw === "you" || pendingOnRaw === "them" || pendingOnRaw === "any"
        ? pendingOnRaw
        : "you";
    const result = await context.localIndexService.getFollowUpCandidates({
      limit: getNumberFlag(parsed.flags, "limit", 25),
      minAgeHours: getNumberFlag(parsed.flags, "age-hours", 24),
      pendingOn,
    });
    process.stdout.write(wantJson ? json(result) : summarizeThreadList(result as Record<string, unknown>));
  });
}

async function runDrafts(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ draftStore }) => {
    const result = await draftStore.listDrafts(isTruthyFlag(parsed.flags.sent));
    if (wantJson) {
      process.stdout.write(json(result));
      return;
    }
    process.stdout.write(
      result.length === 0
        ? "No drafts.\n"
        : result.map((draft, index) => `${index + 1}. ${draft.id} | ${draft.mode} | ${draft.subject}`).join("\n") + "\n",
    );
  });
}

// The single-message shortcuts below go through the same MCP tool handlers as every other
// client, so `<slug>::<id>` account routing, the uidValidity check, runtime policy
// (PROTONMAIL_ALLOWED_ACTIONS, CONFIRM_DESTRUCTIVE) and auditing all apply exactly as they
// do there. They used to call the primary account's IMAP service directly, bypassing all of it.
function structuredResult(result: Record<string, unknown>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: string }>) : [];
  const text = content.find((entry) => entry.type === "text")?.text;
  try {
    const parsed = text ? (JSON.parse(text) as unknown) : undefined;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function runToolShortcut(
  parsed: ParsedCliArgs,
  toolName: string,
  args: Record<string, unknown>,
  render: (data: Record<string, unknown>) => string,
): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = (await client.callTool({ name: toolName, arguments: args })) as Record<string, unknown>;
    if (result.isError === true) {
      printToolCallResult(result, wantJson);
      return;
    }
    const data = structuredResult(result);
    const shortfall = mutationShortfall(data);
    process.stdout.write(wantJson ? json(data) : shortfall ? `Not done: ${shortfall}\n` : render(data));
    if (toolResultExitCode(toolName, result) !== 0) process.exitCode = 1;
  });
}

async function runAttachments(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) {
    throw new Error("attachments requires an emailId, for example: proton-mail-bridge attachments INBOX::123");
  }
  await runToolShortcut(parsed, "list_attachments", { emailId }, (data) => {
    const attachments = Array.isArray(data.attachments) ? (data.attachments as Array<Record<string, unknown>>) : [];
    return attachments.length === 0
      ? "No attachments.\n"
      : attachments.map((attachment, index) => `${index + 1}. ${attachment.filename || attachment.id || "(unnamed)"} | ${attachment.contentType || "unknown"} | ${attachment.kind || "other"}`).join("\n") + "\n";
  });
}

async function runSearch(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  const live = isTruthyFlag(parsed.flags.live);
  const syncBefore = isTruthyFlag(parsed.flags.sync);
  const filters = buildSearchFilters(parsed);

  await withMcpClient(async (client) => {
    // An empty index is refreshed by search_indexed_emails itself; --sync forces a refresh first.
    if (!live && syncBefore) {
      await client.callTool({
        name: "sync_emails",
        arguments: { folder: filters.folder, limitPerFolder: Math.max(filters.limit ?? 25, 100) },
      });
    }
    const result = (await client.callTool({
      name: live ? "search_emails" : "search_indexed_emails",
      arguments: { ...filters },
    })) as Record<string, unknown>;
    if (result.isError === true) {
      printToolCallResult(result, wantJson);
      return;
    }
    const data = structuredResult(result);
    process.stdout.write(wantJson ? json(data) : tableEmails(Array.isArray(data.emails) ? (data.emails as EmailSummary[]) : []));
  });
}

async function runRead(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) {
    throw new Error("read requires an emailId, for example: proton-mail-bridge read INBOX::123");
  }

  await runToolShortcut(parsed, "get_email_by_id", { emailId }, (detail) => {
    const from = Array.isArray(detail.from) ? (detail.from as Array<Record<string, unknown>>) : [];
    const lines = [
      `ID: ${detail.id}`,
      `Subject: ${detail.subject}`,
      `From: ${from.map((entry) => entry.address || entry.name || "").filter(Boolean).join(", ")}`,
      `Date: ${detail.date || detail.internalDate || ""}`,
      "",
      detail.text || detail.preview || "(no text body available)",
    ];
    return `${lines.join("\n")}\n`;
  });
}

// ── write commands ──────────────────────────────────────────────────────────

async function runMove(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  const targetFolder = parsed.positionals[1] || getStringFlag(parsed.flags, "folder");
  if (!emailId) throw new Error("move requires an emailId");
  if (!targetFolder) throw new Error("move requires a target folder as a second argument or --folder");
  await runToolShortcut(parsed, "move_email", { emailId, targetFolder }, (result) => `Moved ${emailId} → ${result.targetFolder}\n`);
}

async function runArchive(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("archive requires an emailId");
  await runToolShortcut(parsed, "archive_email", { emailId }, (result) => `Archived ${emailId} → ${result.targetFolder}\n`);
}

async function runTrash(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("trash requires an emailId");
  await runToolShortcut(parsed, "trash_email", { emailId }, (result) => `Trashed ${emailId} → ${result.targetFolder}\n`);
}

async function runRestore(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("restore requires an emailId");
  await runToolShortcut(
    parsed,
    "restore_email",
    { emailId, targetFolder: getStringFlag(parsed.flags, "folder") },
    (result) => `Restored ${emailId} → ${result.targetFolder}\n`,
  );
}

async function runMarkRead(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("mark-read requires an emailId");
  const isRead = !isTruthyFlag(parsed.flags.unread);
  await runToolShortcut(parsed, "mark_email_read", { emailId, isRead }, (result) => `Marked ${emailId} as ${result.isRead ? "read" : "unread"}\n`);
}

async function runStar(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("star requires an emailId");
  const isStarred = !isTruthyFlag(parsed.flags.unstar);
  await runToolShortcut(parsed, "star_email", { emailId, isStarred }, (result) => `${result.isStarred ? "Starred" : "Unstarred"} ${emailId}\n`);
}

async function runDelete(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("delete requires an emailId");
  await runToolShortcut(
    parsed,
    "delete_email",
    { emailId, confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined },
    () => `Deleted ${emailId}\n`,
  );
}

async function runSend(parsed: ParsedCliArgs): Promise<void> {
  const to = getStringFlag(parsed.flags, "to");
  const cc = getStringFlag(parsed.flags, "cc");
  const bcc = getStringFlag(parsed.flags, "bcc");
  const subject = getStringFlag(parsed.flags, "subject");
  if (!to) throw new Error("send requires --to");
  if (!subject) throw new Error("send requires --subject");

  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  if (!body) throw new Error("send requires --body or body piped via stdin");

  const wantJson = isTruthyFlag(parsed.flags.json);
  const wait = isTruthyFlag(parsed.flags.wait);
  const undoWindowSeconds = parseUndoWindowFlag(parsed);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "send_email",
      arguments: {
        to,
        cc,
        bcc,
        subject,
        body,
        isHtml: isTruthyFlag(parsed.flags.html) || undefined,
        dryRun: isTruthyFlag(parsed.flags["dry-run"]) || undefined,
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
        undoWindowSeconds,
        attachmentPaths: attachmentPathsFlag(parsed),
      },
    });
    const parsedResult = result as Record<string, unknown>;
    const structured = (parsedResult.structuredContent ?? {}) as Record<string, unknown>;

    if (!structured.queued) {
      printToolCallResult(parsedResult, wantJson);
      return;
    }

    if (!wait) {
      printToolCallResult(parsedResult, wantJson);
      if (!wantJson) {
        process.stderr.write(
          "Note: this queued send only fires while an MCP server (e.g. Claude Desktop) is running against the same data directory — this CLI process exits immediately after queuing, so it will NOT deliver on its own. Pass --wait to have this command stay open until it fires or is canceled.\n",
        );
      }
      return;
    }

    // --wait: keep this process (and its spawned server) alive until the
    // queued send actually resolves, closing exactly the gap in the note
    // above — polls list_scheduled_sends since there's no per-id get.
    const id = structured.id;
    if (typeof id !== "string" || !id.trim()) throw new Error("Cannot verify queued send without an id.");
    if (!wantJson) {
      process.stderr.write(`Waiting for queued send ${id} to fire (sendAt ${structured.sendAt})...\n`);
    }
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2000));
      // limit 10000 = every record: the id being waited on must be found however old
      // the queue is (the default page is only the 50 newest).
      const listResult = await client.callTool({ name: "list_scheduled_sends", arguments: { limit: 10000 } });
      const listContent = (listResult as { content?: Array<{ type: string; text?: string }> }).content ?? [];
      const rawText = listContent.find((entry) => entry.type === "text")?.text ?? "{}";
      const items = (JSON.parse(rawText) as { items?: Array<Record<string, unknown>> }).items ?? [];
      const item = items.find((entry) => entry.id === id);
      // "sending" is a transient claimed-but-not-finished state (see the
      // atomic pending->sending claim in DeliveryQueueService.checkDue) —
      // keep polling through it, only stop at a genuinely terminal status.
      if (item?.status !== "pending" && item?.status !== "sending") {
        if (item?.status !== "sent") process.exitCode = 1;
        process.stdout.write(wantJson ? json(item ?? { id, status: "unknown" }) : `${item?.status ?? "unknown"}: ${id}\n`);
        return;
      }
    }
  });
}

// Not getNumberFlag: 0 is a meaningful, valid value here (force an immediate send even
// when the server has a default undo window configured), but getNumberFlag rejects <= 0
// for the flags where only a positive count makes sense (limit, offset, ...).
function parseUndoWindowFlag(parsed: ParsedCliArgs): number | undefined {
  const requested = parseIntegerFlag(parsed.flags, "undo-window", 0, "an integer between 0 and 300");
  if (requested !== undefined && requested > 300) {
    throw new CliUsageError(`--undo-window must be an integer between 0 and 300, got "${String(parsed.flags["undo-window"])}".`);
  }
  return requested;
}

// A CLI process exits right after the call, and the undo-send queue only fires while an
// MCP server (e.g. Claude Desktop) is running against the same data directory — say so
// instead of letting a queued reply/forward look sent.
function noteIfQueued(result: Record<string, unknown>, wantJson: boolean): void {
  const structured = (result.structuredContent ?? {}) as Record<string, unknown>;
  if (structured.queued && !wantJson) {
    process.stderr.write(
      "Note: queued, not sent yet. It only fires while an MCP server (e.g. Claude Desktop) is running against the same data directory — this CLI process exits now. Cancel with cancel-send, or pass --undo-window 0 to send immediately.\n",
    );
  }
}

async function runReply(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("reply requires an emailId");
  const replyAll = isTruthyFlag(parsed.flags["reply-all"]) || isTruthyFlag(parsed.flags.all);

  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  if (!body) throw new Error("reply requires --body or body piped via stdin");

  const wantJson = isTruthyFlag(parsed.flags.json);
  // Goes through the same MCP handler as every other client, so send policy
  // (read-only/allowSend, RESTRICT_OUTBOUND_TO_SELF, CONFIRM_DESTRUCTIVE, account
  // routing) applies here exactly as it does there. This used to build the message and
  // call SMTP directly, bypassing all of it.
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "reply_to_email",
      arguments: { emailId, body, replyAll: replyAll || undefined, confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined, undoWindowSeconds: parseUndoWindowFlag(parsed), attachmentPaths: attachmentPathsFlag(parsed) },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
    noteIfQueued(result as Record<string, unknown>, wantJson);
  });
}

async function runForward(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0];
  if (!emailId) throw new Error("forward requires an emailId");
  const to = parseEmails(getStringFlag(parsed.flags, "to") || "");
  if (to.length === 0) throw new Error("forward requires --to");

  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());

  const wantJson = isTruthyFlag(parsed.flags.json);
  // Same reasoning as runReply: use the shared MCP handler so send policy applies.
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "forward_email",
      arguments: { emailId, to: to.join(", "), body, confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined, undoWindowSeconds: parseUndoWindowFlag(parsed), attachmentPaths: attachmentPathsFlag(parsed) },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
    noteIfQueued(result as Record<string, unknown>, wantJson);
  });
}

async function runCreateFolder(parsed: ParsedCliArgs): Promise<void> {
  const path = parsed.positionals[0] || getStringFlag(parsed.flags, "path");
  if (!path) throw new Error("create-folder requires a path argument");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withServices(async ({ config, imapService, auditService }) => {
    ensureMailboxWriteAllowed(config.runtime);
    const result = await withAudit(auditService, "create_folder", { path }, () => imapService.createFolder(path));
    process.stdout.write(wantJson ? json(result) : `${result.created ? "Created" : "Already existed"}: ${result.path}\n`);
  });
}

async function runRenameFolder(parsed: ParsedCliArgs): Promise<void> {
  const path = parsed.positionals[0] || getStringFlag(parsed.flags, "path");
  const newPath = parsed.positionals[1] || getStringFlag(parsed.flags, "to") || getStringFlag(parsed.flags, "new-path");
  if (!path) throw new Error("rename-folder requires a source path argument");
  if (!newPath) throw new Error("rename-folder requires a target path as second argument or --to");
  // Through the rename_folder handler: renaming moves every message in the folder, so it takes the "move" permission.
  await runToolShortcut(parsed, "rename_folder", { path, newPath }, (result) => `Renamed: ${result.path} → ${result.newPath}\n`);
}

async function runDeleteFolder(parsed: ParsedCliArgs): Promise<void> {
  const path = parsed.positionals[0] || getStringFlag(parsed.flags, "path");
  if (!path) throw new Error("delete-folder requires a path argument");
  // Through the delete_folder handler, so the policy, the confirmation and PROTONMAIL_APPROVAL apply as for delete.
  await runToolShortcut(
    parsed,
    "delete_folder",
    { path, confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined },
    (result) => `Deleted folder: ${result.path}\n`,
  );
}

async function runEmptyFolder(parsed: ParsedCliArgs): Promise<void> {
  const folder = parsed.positionals[0] || getStringFlag(parsed.flags, "folder");
  if (!folder) throw new Error("empty-folder requires a folder argument");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "empty_folder",
      arguments: {
        folder,
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

// The server resolves an empty `match` to the whole folder, so a bulk command with no filter
// would act on up to every message in it. Refuse here, before anything connects.
function requireBulkFilter(command: string, filters: Array<string | undefined>): void {
  if (filters.every((filter) => !filter)) {
    throw new CliUsageError(
      `${command} requires at least one of --from, --subject, --since, --before (without a filter it would match the whole folder). Use --dry-run to preview what a filter matches.`,
    );
  }
}

async function runBulkDelete(parsed: ParsedCliArgs): Promise<void> {
  const from = getStringFlag(parsed.flags, "from");
  const subject = getStringFlag(parsed.flags, "subject");
  const since = getStringFlag(parsed.flags, "since");
  const before = getStringFlag(parsed.flags, "before");
  const maxBatchSize = parseIntegerFlag(parsed.flags, "max", 1, "a positive integer");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "bulk_delete",
      arguments: {
        folder: getStringFlag(parsed.flags, "folder"),
        match: {
          ...(from ? { from } : {}),
          ...(subject ? { subject } : {}),
          ...(since ? { since } : {}),
          ...(before ? { before } : {}),
        },
        dryRun: isTruthyFlag(parsed.flags["dry-run"]) || undefined,
        permanent: isTruthyFlag(parsed.flags.permanent) || undefined,
        maxBatchSize,
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runBulkMove(parsed: ParsedCliArgs): Promise<void> {
  const targetFolder = parsed.positionals[0] || getStringFlag(parsed.flags, "target-folder");
  if (!targetFolder) throw new Error("bulk-move requires a target folder argument");
  const from = getStringFlag(parsed.flags, "from");
  const subject = getStringFlag(parsed.flags, "subject");
  const since = getStringFlag(parsed.flags, "since");
  const before = getStringFlag(parsed.flags, "before");
  const maxBatchSize = parseIntegerFlag(parsed.flags, "max", 1, "a positive integer");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "bulk_move",
      arguments: {
        targetFolder,
        folder: getStringFlag(parsed.flags, "folder"),
        match: {
          ...(from ? { from } : {}),
          ...(subject ? { subject } : {}),
          ...(since ? { since } : {}),
          ...(before ? { before } : {}),
        },
        dryRun: isTruthyFlag(parsed.flags["dry-run"]) || undefined,
        maxBatchSize,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runClearCache(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "clear_cache", arguments: {} });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runGetLogs(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "get_logs",
      arguments: {
        limit: getNumberFlag(parsed.flags, "limit", 100),
        level: getStringFlag(parsed.flags, "level"),
        offset: getStringFlag(parsed.flags, "offset") ? getOffsetFlag(parsed.flags, "offset", 0) : undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runFolderStats(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "folder_stats",
      arguments: { folder: parsed.positionals[0] || getStringFlag(parsed.flags, "folder") },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

// draft commands go through withMcpClient to reuse policy/remote-sync logic in index.ts
async function runEmails(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "get_emails",
      arguments: {
        folder: getStringFlag(parsed.flags, "folder") || "INBOX",
        limit: getNumberFlag(parsed.flags, "limit", 50),
        offset: getOffsetFlag(parsed.flags, "offset", 0),
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runThread(parsed: ParsedCliArgs): Promise<void> {
  const threadId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!threadId) throw new Error("thread requires a threadId");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "get_thread_by_id", arguments: { threadId } });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runThreadBrief(parsed: ParsedCliArgs): Promise<void> {
  const threadId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!threadId) throw new Error("thread-brief requires a threadId");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "get_thread_brief", arguments: { threadId } });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runActionable(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "get_actionable_threads",
      arguments: { limit: getNumberFlag(parsed.flags, "limit", 25) },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDocumentThreads(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "find_document_threads",
      arguments: {
        category: getStringFlag(parsed.flags, "category"),
        query: parsed.positionals.join(" ") || undefined,
        limit: getNumberFlag(parsed.flags, "limit", 25),
        sync: isTruthyFlag(parsed.flags.sync) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runMeetingContext(parsed: ParsedCliArgs): Promise<void> {
  const person = parsed.positionals[0] || getStringFlag(parsed.flags, "person");
  const domain = getStringFlag(parsed.flags, "domain");
  if (!person && !domain) throw new Error("meeting-context requires a person argument or --domain");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "prepare_meeting_context",
      arguments: {
        person,
        domain,
        limit: getNumberFlag(parsed.flags, "limit", 10),
        sync: isTruthyFlag(parsed.flags.sync) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runThreadAction(parsed: ParsedCliArgs): Promise<void> {
  const threadId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  const action = parsed.positionals[1] || getStringFlag(parsed.flags, "action");
  if (!threadId) throw new Error("thread-action requires a threadId");
  if (!action) throw new Error("thread-action requires an action (mark_read|mark_unread|star|unstar|archive|trash|restore)");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "apply_thread_action",
      arguments: {
        threadId,
        action,
        targetFolder: getStringFlag(parsed.flags, "folder"),
        unreadOnly: isTruthyFlag(parsed.flags["unread-only"]) || undefined,
        dryRun: isTruthyFlag(parsed.flags["dry-run"]) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runBatch(parsed: ParsedCliArgs): Promise<void> {
  const action = parsed.positionals[0] || getStringFlag(parsed.flags, "action");
  const emailIds = parsed.positionals.slice(1).join(",") || getStringFlag(parsed.flags, "ids");
  if (!action) throw new Error("batch requires an action (mark_read|mark_unread|star|unstar|archive|trash|restore)");
  if (!emailIds) throw new Error("batch requires email ids as positional args or --ids");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "batch_email_action",
      arguments: {
        emailIds,
        action,
        targetFolder: getStringFlag(parsed.flags, "folder"),
        dryRun: isTruthyFlag(parsed.flags["dry-run"]) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runStats(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "get_email_stats", arguments: {} });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runAnalytics(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "get_email_analytics", arguments: {} });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runContacts(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "get_contacts",
      arguments: { limit: getNumberFlag(parsed.flags, "limit", 100) },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runBrief(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  const args: Record<string, unknown> = { limit: getNumberFlag(parsed.flags, "limit", 5) };
  const account = getStringFlag(parsed.flags, "account");
  const since = getStringFlag(parsed.flags, "since");
  if (account) args.account = account;
  if (since) args.since = since;
  if (isTruthyFlag(parsed.flags.sync)) args.syncBefore = true;
  if (isTruthyFlag(parsed.flags["mark-seen"])) args.markSeen = true;
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "get_brief", arguments: args });
    printToolCallResult(result as Record<string, unknown>, wantJson);
    // The same few lines as a system notification, so a scheduled run reaches you without opening anything.
    if (isTruthyFlag(parsed.flags.notify) && !result.isError) {
      const text = (result.content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text;
      const brief = text ? (JSON.parse(text) as BriefNotification) : undefined;
      if (brief?.text?.length) await sendSystemNotification("Proton Mail brief", brief.text.join("\n"), { publicBody: briefCounts(brief) });
    }
  });
}

async function runVolumeTrends(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "get_volume_trends",
      arguments: { days: getNumberFlag(parsed.flags, "days", 30) },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runWatch(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "wait_for_mailbox_changes",
      arguments: {
        folder: getStringFlag(parsed.flags, "folder") || "INBOX",
        timeoutSeconds: getNumberFlag(parsed.flags, "timeout", 15),
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

interface BriefNotification {
  text?: string[];
  newMail?: { total?: number };
  flagged?: unknown[];
  needsReply?: unknown[];
  waitingOnOthers?: unknown[];
  commitments?: Array<{ overdue?: boolean }>;
}

// A brief without names or subjects, for a notifier that takes its text as a process argument.
function briefCounts(brief: BriefNotification): string {
  return [
    `${brief.newMail?.total ?? 0} new`,
    `${brief.needsReply?.length ?? 0} waiting for your reply`,
    `${brief.flagged?.length ?? 0} suspicious`,
    `${brief.waitingOnOthers?.length ?? 0} overdue replies`,
    `${brief.commitments?.filter((item) => item.overdue).length ?? 0} overdue commitments`,
  ].join(", ");
}

// Process arguments are visible to every local user, so mail text goes to osascript on stdin, and notify-send, which
// only takes arguments, gets `publicBody` when the body holds mail text.
export async function sendSystemNotification(
  title: string,
  body: string,
  options: { publicBody?: string; platform?: NodeJS.Platform; spawn?: typeof spawn } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const start = options.spawn ?? spawn;
  const finished = (child: ReturnType<typeof spawn>) => new Promise<void>((resolve) => {
    child.on("close", () => { resolve(); });
    child.on("error", () => { resolve(); }); // the notifier may not be installed
  });
  try {
    if (platform === "darwin") {
      const child = start("osascript", ["-"], { stdio: ["pipe", "ignore", "ignore"] });
      const done = finished(child);
      child.stdin?.on("error", () => {});
      child.stdin?.end(`display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`);
      await done;
    } else if (platform === "linux") {
      await finished(start("notify-send", [title, options.publicBody ?? body], { stdio: "ignore" }));
    }
    // Windows: no built-in toast without extra deps — stdout line is the fallback
  } catch {
    // Silent — stdout already carries the event
  }
}

// What `notify` should tell the user when its own watch starts or stops working. A problem is announced once per
// cause (not every retry), and recovery once; `cause` is what the caller passes back in as `previous`.
export function watchHealthNotice(
  previous: string | undefined,
  error: unknown,
): { cause: string | undefined; notice?: { title: string; body: string } } {
  if (error === null) {
    return previous
      ? { cause: undefined, notice: { title: "Proton Mail Bridge Client", body: "The connection to Bridge works again." } }
      : { cause: undefined };
  }
  const cause = diagnoseConnectionFailure(error)?.cause ?? "failed";
  if (cause === previous) return { cause };
  const body =
    diagnoseConnectionFailure(error)?.suggestion ??
    `The mailbox watch stopped working: ${error instanceof Error ? error.message : String(error)}`;
  return { cause, notice: { title: "Proton Mail Bridge Client needs attention", body } };
}

async function runNotify(parsed: ParsedCliArgs): Promise<void> {
  const folder = getStringFlag(parsed.flags, "folder") || "INBOX";
  const timeoutSeconds = getNumberFlag(parsed.flags, "timeout", 30);

  const config = buildConfigFromEnv();
  await secureDataDir(config);
  const imapService = new SimpleIMAPService(config);

  let running = true;
  let previousCount: number | undefined;
  let problemCause: string | undefined;

  // Exit from the handler itself: the loop may be parked in a connect, an IDLE or a retry wait that would otherwise
  // outlast launchd's/systemd's stop timeout.
  // `stopping` makes this the only place that prints "Stopped." and exits, and ignores a second signal.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    running = false;
    void Promise.race([imapService.disconnect().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 500))]).then(() => {
      process.stderr.write("[notify] Stopped.\n");
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  process.stderr.write(`[notify] Watching ${folder} for new mail (IMAP IDLE). Ctrl+C to stop.\n`);

  while (running) {
    try {
      const result = await imapService.waitForMailboxChanges({
        folder,
        timeoutMs: timeoutSeconds * 1000,
      });

      if (!running) break;

      const recovered = watchHealthNotice(problemCause, null);
      if (recovered.notice) {
        await sendSystemNotification(recovered.notice.title, recovered.notice.body);
        process.stdout.write(JSON.stringify({ event: "recovered", at: result.checkedAt }) + "\n");
      }
      problemCause = recovered.cause;

      if (result.changed) {
        const existsEvent = result.events.find((e) => e["type"] === "exists");
        if (existsEvent) {
          const newCount = typeof existsEvent["count"] === "number" ? (existsEvent["count"] as number) : undefined;
          const delta =
            previousCount !== undefined && newCount !== undefined && newCount > previousCount
              ? newCount - previousCount
              : undefined;
          previousCount = newCount ?? previousCount;

          const n = delta ?? 1;
          const body = `${n} new message${n !== 1 ? "s" : ""} in ${folder}`;
          await sendSystemNotification("Proton Mail", body);
          process.stdout.write(
            JSON.stringify({ event: "new_mail", folder, count: n, at: result.checkedAt }) + "\n",
          );
        } else {
          // flags / expunge only — track count but don't notify
          const existsOnAny = result.events.find((e) => typeof e["count"] === "number");
          if (existsOnAny) previousCount = existsOnAny["count"] as number;
        }
      }
    } catch (error) {
      if (!running) break;
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[notify] Watch error: ${msg}\n`);
      const health = watchHealthNotice(problemCause, error);
      problemCause = health.cause;
      if (health.notice) {
        await sendSystemNotification(health.notice.title, health.notice.body);
        process.stdout.write(JSON.stringify({ event: "problem", cause: health.cause, message: health.notice.body }) + "\n");
      }
      // Simple backoff before retrying; a rejected login will not fix itself in seconds.
      // Not unref'd: this wait is what keeps the daemon alive between attempts, and the notice that the connection works
      // again can only come from a process that is still running.
      await new Promise<void>((resolve) => { setTimeout(resolve, health.cause === "authentication_failed" ? 120_000 : 15_000); });
    }
  }

  try {
    await imapService.disconnect();
  } catch {
    // ignore
  }
  if (!stopping) process.stderr.write("[notify] Stopped.\n");
}

async function runTestEmail(parsed: ParsedCliArgs): Promise<void> {
  const to = parsed.positionals[0] || getStringFlag(parsed.flags, "to");
  if (!to) throw new Error("test-email requires a recipient address");
  if (!isValidEmail(to)) throw new Error("test-email: invalid email address");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "send_test_email",
      arguments: {
        to,
        customMessage: getTextFlag(parsed.flags, "message"),
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftCreate(parsed: ParsedCliArgs): Promise<void> {
  const to = getStringFlag(parsed.flags, "to") || "";
  const subject = getStringFlag(parsed.flags, "subject");
  if (!subject) throw new Error("draft-create requires --subject");
  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  if (!body) throw new Error("draft-create requires --body or body piped via stdin");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "create_draft",
      arguments: { to, subject, body, cc: getStringFlag(parsed.flags, "cc") || "", bcc: getStringFlag(parsed.flags, "bcc") || "", attachmentPaths: attachmentPathsFlag(parsed), confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftRead(parsed: ParsedCliArgs): Promise<void> {
  const draftId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!draftId) throw new Error("draft-read requires a draft id");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "get_draft", arguments: { draftId } });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftUpdate(parsed: ParsedCliArgs): Promise<void> {
  const draftId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!draftId) throw new Error("draft-update requires a draft id");
  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "update_draft",
      arguments: {
        draftId,
        to: getStringFlag(parsed.flags, "to"),
        cc: getStringFlag(parsed.flags, "cc"),
        bcc: getStringFlag(parsed.flags, "bcc"),
        subject: getStringFlag(parsed.flags, "subject"),
        body: body || undefined,
        notes: getTextFlag(parsed.flags, "notes"),
        attachmentPaths: attachmentPathsFlag(parsed),
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftReply(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!emailId) throw new Error("draft-reply requires an emailId");
  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  if (!body) throw new Error("draft-reply requires --body or body piped via stdin");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "create_reply_draft",
      arguments: {
        emailId,
        body,
        replyAll: isTruthyFlag(parsed.flags["reply-all"]) || isTruthyFlag(parsed.flags.all) || undefined,
        cc: getStringFlag(parsed.flags, "cc"),
        bcc: getStringFlag(parsed.flags, "bcc"),
        notes: getTextFlag(parsed.flags, "notes"),
        attachmentPaths: attachmentPathsFlag(parsed),
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftForward(parsed: ParsedCliArgs): Promise<void> {
  const emailId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  const to = getStringFlag(parsed.flags, "to");
  if (!emailId) throw new Error("draft-forward requires an emailId");
  if (!to) throw new Error("draft-forward requires --to");
  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "create_forward_draft",
      arguments: { emailId, to, body: body || undefined, cc: getStringFlag(parsed.flags, "cc"), bcc: getStringFlag(parsed.flags, "bcc"), notes: getTextFlag(parsed.flags, "notes"), attachmentPaths: attachmentPathsFlag(parsed), confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftSync(parsed: ParsedCliArgs): Promise<void> {
  const draftId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!draftId) throw new Error("draft-sync requires a draft id");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "sync_draft_to_remote", arguments: { draftId } });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runRemoteDrafts(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "list_remote_drafts",
      arguments: { limit: getNumberFlag(parsed.flags, "limit", 50), offset: getOffsetFlag(parsed.flags, "offset", 0) },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftThreadReply(parsed: ParsedCliArgs): Promise<void> {
  const threadId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!threadId) throw new Error("draft-thread-reply requires a threadId");
  const body = getTextFlag(parsed.flags, "body") ?? (await readStdinBody());
  if (!body) throw new Error("draft-thread-reply requires --body or body piped via stdin");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "create_thread_reply_draft",
      arguments: {
        threadId,
        body,
        replyAll: isTruthyFlag(parsed.flags["reply-all"]) || isTruthyFlag(parsed.flags.all) || undefined,
        cc: getStringFlag(parsed.flags, "cc"),
        bcc: getStringFlag(parsed.flags, "bcc"),
        notes: getTextFlag(parsed.flags, "notes"),
        attachmentPaths: attachmentPathsFlag(parsed),
        confirmed: isTruthyFlag(parsed.flags.confirmed) || undefined,
      },
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftSend(parsed: ParsedCliArgs): Promise<void> {
  const draftId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!draftId) throw new Error("draft-send requires a draft id");
  const wantJson = isTruthyFlag(parsed.flags.json);
  // Found live: this ignored --args entirely, so `draft-send <id> --args
  // '{"dryRun":true}'` silently sent for real instead of previewing — the
  // exact opposite of what dryRun promises. Merge it in like every
  // table-driven 1:1 command already does (see parseToolArgs's other call
  // site above).
  const args: Record<string, unknown> = { draftId };
  Object.assign(args, (await parseToolArgs(parsed)) ?? {});
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "send_draft", arguments: args });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runDraftDelete(parsed: ParsedCliArgs): Promise<void> {
  const draftId = parsed.positionals[0] || getStringFlag(parsed.flags, "id");
  if (!draftId) throw new Error("draft-delete requires a draft id");
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: "delete_draft", arguments: { draftId } });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

// Delegation grants are made and revoked here and nowhere else: they are read and written straight from the account's data
// directory, never through an MCP tool, so a model that has only MCP tools cannot grant itself anything.
function grantStores(parsed: ParsedCliArgs, options: { single: boolean }): Array<{ account: AccountConfig; grants: GrantService }> {
  const { accounts, dataDir } = buildConfigFromEnv();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dataDir, 0o700);
  } catch {
    // as at server start: a file system without modes must not stop the command
  }
  const wanted = getStringFlag(parsed.flags, "account");
  const chosen = wanted ? accounts.filter((account) => account.address.toLowerCase() === wanted.toLowerCase() || account.slug === wanted) : accounts;
  if (chosen.length === 0) throw new CliUsageError(`Unknown account "${wanted}". Configured: ${accounts.map((account) => account.slug).join(", ")}`);
  if (options.single && !wanted && chosen.length > 1) throw new CliUsageError(`Several accounts are configured; name one with --account (${accounts.map((account) => account.slug).join(", ")}).`);
  return chosen.map((account) => ({ account, grants: new GrantService({ dataDir: account.dataDir, smtp: account.smtp }, account.address) }));
}

const GRANT_SPAN_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

// "30m", "12h", "7d" from now, or a timestamp. Without a UTC offset it is local time; a bare date is the start of that day.
export function parseGrantExpiry(value: string, now = new Date()): Date {
  const span = /^(\d{1,4})([mhd])$/.exec(value.trim());
  const date = span
    ? new Date(now.getTime() + Number(span[1]) * GRANT_SPAN_MS[span[2] as keyof typeof GRANT_SPAN_MS])
    : ((/^\d{4}-\d{2}-\d{2}/.test(value.trim()) ? parseWhen(value) : undefined) ?? new Date(Number.NaN));
  if (Number.isNaN(date.getTime())) throw new CliUsageError(`--expires must be like 30m, 12h, 7d or a timestamp such as 2026-11-05T18:00:00Z, got "${value}".`);
  return date;
}

const grantLine = (grant: Grant, now: Date): string =>
  [
    grant.id,
    grant.account,
    grant.tools.join(","),
    grant.recipients.join(","),
    `${grant.maxUses - grant.usedCount}/${grant.maxUses} uses left`,
    `expires ${grant.expiresAt}`,
    ...(grantStatus(grant, now) === "active" ? [] : [grantStatus(grant, now)]),
    JSON.stringify(grant.note),
  ].join(" | ");

// A grant is made or revoked only by a person at a terminal: both stdin and stdout must be one, the whole grant is shown, and
// a phrase that names its recipient count (or id) is typed back. There is no flag, variable or argument that answers for the
// person, so a model that can run shell commands is stopped here (one that can write grants.json itself is not: the file is not signed).
export const isInteractiveTerminal = (input: { isTTY?: boolean } | undefined = process.stdin, output: { isTTY?: boolean } | undefined = process.stdout): boolean =>
  Boolean(input?.isTTY && output?.isTTY);
export const grantCreatePhrase = (recipientCount: number): string => `grant ${recipientCount} recipient${recipientCount === 1 ? "" : "s"}`;
export const grantRevokePhrase = (id: string): string => `revoke ${id}`;

export interface GrantTerminal {
  isInteractive(): boolean;
  /** Shows the text and returns the line the person typed ("" when the input ended). */
  ask(text: string): Promise<string>;
  write(text: string): void;
}

const grantTerminal: GrantTerminal = {
  isInteractive: () => isInteractiveTerminal(),
  ask: (text) => {
    const lines = createInterface({ input: process.stdin, output: process.stdout });
    return new Promise<string>((resolve) => {
      lines.once("close", () => resolve(""));
      lines.question(text, resolve);
    }).finally(() => lines.close());
  },
  write: (text) => void process.stdout.write(text),
};

function requireTerminal(terminal: GrantTerminal, what: string): void {
  if (!terminal.isInteractive()) {
    throw new Error(`${what} needs an interactive terminal (stdin and stdout) and a person to confirm it; it cannot be run from a script or by the assistant. Nothing was changed.`);
  }
}

async function confirmAtTerminal(terminal: GrantTerminal, summary: string, phrase: string): Promise<void> {
  const answer = await terminal.ask(`${summary}\nTo confirm, type exactly: ${phrase}\n> `);
  if (answer.trim() !== phrase) throw new Error("Not confirmed. Nothing was changed.");
}

// Interactive and human-run only, like grant-create: a script or the assistant cannot answer for the person.
export async function runSetupAttachments(parsed: ParsedCliArgs, terminal: GrantTerminal = grantTerminal, options: SetupAttachmentsOptions = {}): Promise<SetupAttachmentsResult> {
  requireTerminal(terminal, "setup-attachments");
  return await setupAttachmentsFolder(terminal, { ...options, dir: getStringFlag(parsed.flags, "dir") ?? options.dir });
}

export async function runGrantCreate(parsed: ParsedCliArgs, terminal: GrantTerminal = grantTerminal): Promise<void> {
  const [{ account, grants }] = grantStores(parsed, { single: true });
  const split = (key: string) => (getStringFlag(parsed.flags, key) ?? "").split(/[,\s]+/).filter(Boolean);
  const tools = split("tools");
  const recipients = split("recipients");
  const expires = getStringFlag(parsed.flags, "expires");
  if (tools.length === 0) throw new CliUsageError(`--tools is required: ${GRANTABLE_TOOLS.join(", ")} (comma-separated).`);
  if (recipients.length === 0) throw new CliUsageError("--recipients is required: exact addresses and/or @domain entries (comma-separated).");
  if (!expires) throw new CliUsageError(`--expires is required (30m, 12h, 7d or a timestamp; at most ${MAX_GRANT_DAYS} days).`);
  const maxUses = parseIntegerFlag(parsed.flags, "uses", 1, `a whole number from 1 to ${MAX_GRANT_USES}`) ?? 1;
  const input = { note: getTextFlag(parsed.flags, "note"), tools, recipients, maxUses, expiresAt: parseGrantExpiry(expires) };
  let plan: ReturnType<GrantService["planGrant"]>;
  try {
    plan = grants.planGrant(input);
  } catch (error) {
    if (error instanceof InvalidArgumentError) throw new CliUsageError(error.message);
    throw error;
  }
  requireTerminal(terminal, "grant-create");
  await confirmAtTerminal(
    terminal,
    [
      `New grant for ${account.address}:`,
      `  tools:      ${plan.tools.join(", ")}`,
      `  recipients: ${plan.recipients.join(", ")} (every To, Cc and Bcc must match)`,
      `  uses:       ${plan.maxUses}`,
      `  expires:    ${plan.expiresAt.toISOString()}`,
      `  note:       ${JSON.stringify(plan.note)}`,
      "With PROTONMAIL_DELEGATION=on the assistant can then send these without asking you again.",
    ].join("\n"),
    grantCreatePhrase(plan.recipients.length),
  );
  let grant: Grant;
  try {
    grant = await grants.createGrant({ ...input, expiresAt: plan.expiresAt });
  } catch (error) {
    if (error instanceof InvalidArgumentError) throw new CliUsageError(error.message);
    throw error;
  }
  if (isTruthyFlag(parsed.flags.json)) {
    terminal.write(json(grant));
    return;
  }
  terminal.write(
    [
      `Grant ${grant.id} created for ${account.address}.`,
      `  tools:      ${grant.tools.join(", ")}`,
      `  recipients: ${grant.recipients.join(", ")} (every To, Cc and Bcc must match)`,
      `  uses:       ${grant.maxUses}`,
      `  expires:    ${grant.expiresAt}`,
      `  note:       ${JSON.stringify(grant.note)}`,
      "Only a server started with PROTONMAIL_DELEGATION=on honours it. Revoke it with: grant-revoke " + grant.id,
      "",
    ].join("\n"),
  );
}

async function runGrantList(parsed: ParsedCliArgs): Promise<void> {
  const now = new Date();
  const all = isTruthyFlag(parsed.flags.all);
  const found = (await Promise.all(grantStores(parsed, { single: false }).map(({ grants }) => grants.list()))).flat();
  const shown = found
    .filter((grant) => all || grantStatus(grant, now) === "active")
    .sort((left, right) => Date.parse(left.expiresAt) - Date.parse(right.expiresAt));
  if (isTruthyFlag(parsed.flags.json)) {
    process.stdout.write(json(shown.map((grant) => ({ ...grant, status: grantStatus(grant, now) }))));
    return;
  }
  process.stdout.write(shown.length === 0 ? `No ${all ? "" : "active "}grants.\n` : `${shown.map((grant) => grantLine(grant, now)).join("\n")}\n`);
}

export async function runGrantRevoke(parsed: ParsedCliArgs, terminal: GrantTerminal = grantTerminal): Promise<void> {
  const id = parsed.positionals[0];
  if (!id) throw new CliUsageError("grant-revoke requires a grant id (see grant-list).");
  requireTerminal(terminal, "grant-revoke");
  for (const { account, grants } of grantStores(parsed, { single: false })) {
    const grant = (await grants.list()).find((candidate) => candidate.id === id);
    if (!grant) continue;
    await confirmAtTerminal(terminal, `Revoke this grant for ${account.address}:\n  ${grantLine(grant, new Date())}`, grantRevokePhrase(grant.id));
    const result = await grants.revokeGrant(id);
    terminal.write(isTruthyFlag(parsed.flags.json) ? json({ id, account: account.address, revoked: true, alreadyRevoked: result.alreadyRevoked }) : `${result.alreadyRevoked ? "Already revoked" : "Revoked"}: ${id} (${account.address})\n`);
    return;
  }
  throw new Error(`No grant ${JSON.stringify(id.slice(0, 40))} found.`);
}

async function runTools(parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  await withMcpClient(async (client) => {
    const result = await client.listTools();
    if (wantJson) {
      process.stdout.write(json(result));
      return;
    }
    process.stdout.write(
      result.tools.length === 0
        ? "No MCP tools exposed.\n"
        : result.tools
            .map((tool, index) => `${index + 1}. ${tool.name}${tool.description ? ` | ${tool.description}` : ""}`)
            .join("\n") + "\n",
    );
  });
}

// At a terminal the person is asked for a download folder here: the server the CLI starts has no way to ask, and without a
// terminal it returns the instructions instead. Only what is typed counts; an empty line or an ended input cancels.
export async function askDownloadFolderAtTerminal(name: string, args: Record<string, unknown>, terminal: GrantTerminal = grantTerminal): Promise<void> {
  if (!savesToDisk(name, args) || safetyEnv("PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR") || !terminal.isInteractive()) return;
  const server = {
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async ({ message }: { message: string }) => {
      const answer = (await terminal.ask(`${message}\nType y to use the proposal or another full path; an empty line or n cancels.\n> `)).trim();
      if (!answer || /^(n|no|cancel)$/i.test(answer)) return { action: "cancel" };
      return { action: "accept", content: /^(y|yes)$/i.test(answer) ? { choice: USE_PROPOSAL } : { choice: OTHER_PATH, folder: answer } };
    },
  } as unknown as ElicitingServer;
  await ensureDownloadFolder({ config: buildConfigFromEnv(), server });
}

async function runTool(parsed: ParsedCliArgs): Promise<void> {
  const toolName = parsed.positionals[0];
  if (!toolName) {
    throw new Error("tool requires a tool name, for example: proton-mail-bridge tool get_connection_status");
  }

  const wantJson = isTruthyFlag(parsed.flags.json);
  const args = await parseToolArgs(parsed);
  await askDownloadFolderAtTerminal(toolName, args ?? {});

  await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: toolName,
      arguments: args,
    });
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

// Dedicated 1:1 CLI subcommand for every remaining MCP tool that has no
// hand-written command above (either a brand-new tool, or an older one that
// was only ever reachable via the generic `tool <name> --args` escape
// hatch). Required fields are taken positionally, in schema order; anything
// else (optional flags, arrays, nested objects) goes through --args, same
// as `tool`. Tools with a friendlier hand-written command already above
// (e.g. move_email -> `move`) are intentionally NOT duplicated here.
interface ToolOnlyCommand {
  command: string;
  tool: string;
  positionals: string[];
  help: string;
  // When set, this field is read from --file <path> instead of a shell
  // positional (for content too large/unwieldy to pass as an argv token,
  // e.g. a full .eml source). Not included in `positionals`.
  fileField?: string;
  // Companion arg name the file's raw bytes are sent as, base64-encoded,
  // instead of fileField's UTF-8 decode — for tools (like import_email)
  // that accept a byte-exact alternative. A real .eml file frequently uses
  // a legacy 8-bit charset (ISO-8859-1, Windows-1252, ...) outside of its
  // MIME-encoded parts; decoding those bytes as UTF-8 corrupts or throws.
  fileFieldBase64?: string;
  // Boolean flags forwarded to the tool under their own name (e.g. --checkConnections).
  boolFlags?: string[];
  // Flags with a value, forwarded the same way (e.g. --format pdf).
  valueFlags?: string[];
}

export const TOOL_ONLY_COMMANDS: ToolOnlyCommand[] = [
  { command: "cancel-send", tool: "cancel_send", positionals: ["id"], help: "Cancel a send queued by PROTONMAIL_SEND_DELAY_SECONDS" },
  { command: "list-scheduled-sends", tool: "list_scheduled_sends", positionals: [], help: "List queued/scheduled sends (rediscover an id for cancel-send)" },
  { command: "unsubscribe-info", tool: "get_unsubscribe_info", positionals: ["emailId"], help: "Read List-Unsubscribe details for a message" },
  { command: "unsubscribe-sender", tool: "unsubscribe_sender", positionals: ["emailId"], help: "Execute a mailto unsubscribe (--args '{\"confirmed\":true}' if required)" },
  { command: "reply-to-email", tool: "reply_to_email", positionals: ["emailId", "body"], help: "Immediately send a reply (full tool: attachments/dryRun via --args)" },
  { command: "set-reply-reminder", tool: "set_reply_reminder", positionals: ["emailId"], help: "Remind me if nobody answers this message (--args '{\"afterDays\":5}')" },
  { command: "list-reply-reminders", tool: "list_reply_reminders", positionals: [], help: "List reply reminders: waiting, due, answered" },
  { command: "cancel-reply-reminder", tool: "cancel_reply_reminder", positionals: ["id"], help: "Delete a reply reminder" },
  { command: "respond-to-invite", tool: "respond_to_invite", positionals: ["emailId", "response"], help: "Accept / decline / tentative a calendar invitation (--args '{\"dryRun\":true}' to preview)" },
  { command: "reply-all-email", tool: "reply_all_email", positionals: ["emailId", "body"], help: "Immediately reply to all recipients" },
  { command: "forward-email", tool: "forward_email", positionals: ["emailId", "to"], help: "Immediately forward a message, preserving attachments" },
  { command: "list-drafts", tool: "list_drafts", positionals: [], help: "List local drafts (tool form; see also `drafts`)" },
  { command: "schedule-draft", tool: "schedule_draft", positionals: ["draftId", "sendAt"], help: "Queue a saved draft to send at a future time" },
  { command: "get-email-by-id", tool: "get_email_by_id", positionals: ["emailId"], help: "Fetch one email (tool form; see also `read`)" },
  { command: "get-emails-by-ids", tool: "get_emails_by_ids", positionals: ["emailIds"], help: "Fetch up to 25 emails by comma-separated ids" },
  { command: "search-emails", tool: "search_emails", positionals: [], help: "Live IMAP search (tool form; see also `search --live`)" },
  { command: "get-folders", tool: "get_folders", positionals: [], help: "List folders (tool form; see also `folders`)" },
  { command: "sync-folders", tool: "sync_folders", positionals: [], help: "Refresh the in-memory folder list from IMAP" },
  { command: "mark-email-read", tool: "mark_email_read", positionals: ["emailId"], help: "Mark read/unread (tool form; see also `mark-read`)" },
  { command: "star-email", tool: "star_email", positionals: ["emailId"], help: "Star/unstar (tool form; see also `star`)" },
  { command: "move-email", tool: "move_email", positionals: ["emailId", "targetFolder"], help: "Move an email (tool form; see also `move`)" },
  { command: "archive-email", tool: "archive_email", positionals: ["emailId"], help: "Archive an email (tool form; see also `archive`)" },
  { command: "trash-email", tool: "trash_email", positionals: ["emailId"], help: "Move to Trash (tool form; see also `trash`)" },
  { command: "restore-email", tool: "restore_email", positionals: ["emailId"], help: "Restore from Trash (tool form; see also `restore`)" },
  { command: "snooze-email", tool: "snooze_email", positionals: ["emailId", "wakeAt"], help: "Snooze a message until wakeAt (ISO timestamp)" },
  { command: "cancel-snooze", tool: "cancel_snooze", positionals: ["id"], help: "Wake a snoozed email immediately" },
  { command: "list-snoozed", tool: "list_snoozed", positionals: [], help: "List snoozed emails (rediscover an id for cancel-snooze)" },
  { command: "create-template", tool: "create_template", positionals: ["name", "subject", "body"], help: "Save a reusable email template" },
  { command: "preview-autoresponder", tool: "preview_autoresponder", positionals: [], help: "Show what the automatic reply would do with recent mail, without doing it (--account, --days)" },
  { command: "suggest-rules", tool: "suggest_rules", positionals: [], help: "Scan the mail in the index and propose rules (--account, --days, --minMessages); changes nothing" },
  { command: "rules", tool: "get_rules", positionals: [], help: "Show the mailbox rules, the proposals waiting and what the rules did (--account)" },
  { command: "set-rule", tool: "set_rule", positionals: [], help: "Create, change or accept a proposal as a rule (--proposalId, --id, --name, --enabled, --when, --actions, --confirmed)" },
  { command: "delete-rule", tool: "delete_rule", positionals: ["id"], help: "Delete a rule, or dismiss a proposal" },
  { command: "export-sieve", tool: "export_sieve", positionals: [], help: "Turn the rules into a Sieve script for Proton's own filters, listing what cannot be expressed (--ruleId, --account)" },
  { command: "apply-rules", tool: "apply_rules", positionals: [], help: "Run the rules on mail already in the index; a preview unless --dryRun false (--ruleId, --limit, --confirmed)" },
  { command: "plan-inbox", tool: "plan_inbox", positionals: [], help: "Prepare a batch of mailbox changes to approve at once (--args '{\"scan\":true,\"limit\":30}')" },
  { command: "approve-plan", tool: "approve_plan", positionals: ["planId"], help: "Apply a plan from plan-inbox (--args '{\"exclude\":[3]}')" },
  { command: "plans", tool: "list_plans", positionals: [], help: "Stored plans: status, age, items, whether undo data is held, the cap and the slots left (--account)" },
  { command: "undo-plan", tool: "undo_plan", positionals: ["planId"], help: "Put back what an approved plan changed" },
  { command: "define-category", tool: "define_category", positionals: ["name"], help: "Define or change an inbox category of your own (--args '{\"keywords\":[\"invoice\"],\"label\":\"Receipts\"}'; '{\"starter\":true}' for the starter set)" },
  { command: "categories", tool: "list_categories", positionals: [], help: "Your inbox categories and what corrections taught them (--account)" },
  { command: "categorize-inbox", tool: "categorize_inbox", positionals: [], help: "Sort recent INBOX mail into your categories with the reasons; a preview unless --args '{\"dryRun\":false}' (then a plan for approve-plan)" },
  { command: "correct-category", tool: "correct_category", positionals: ["emailId", "category"], help: "Teach the categories where a message belongs; shows what else would change" },
  { command: "find-commitments", tool: "find_commitments", positionals: [], help: "Find sentences that look like promises in recent mail (--args '{\"days\":7,\"direction\":\"both\"}')" },
  { command: "set-commitment", tool: "set_commitment", positionals: [], help: "Record a commitment, or close one (--args '{\"text\":\"...\",\"direction\":\"mine\",\"due\":\"2026-11-05\"}')" },
  { command: "commitments", tool: "list_commitments", positionals: [], help: "The commitment ledger: overdue, due today, open, probably done (--args '{\"status\":\"all\"}')" },
  { command: "find-contact", tool: "find_contact", positionals: ["query"], help: "A person by name or address: addresses, organisation, tags, notes, counts both ways, last subjects" },
  { command: "resolve-recipient", tool: "resolve_recipient", positionals: ["query"], help: "Suggest who a name, nickname or mistyped address means (candidates with confidence; never picks one for you)" },
  { command: "set-contact", tool: "set_contact", positionals: ["address"], help: "Tag, name, add aliases to, annotate, merge or unmerge a contact (--args '{\"addTags\":[\"vip\"]}' or '{\"mergeWith\":\"other@example.com\"}' or '{\"unmerge\":true}')" },
  { command: "import-contacts", tool: "import_contacts", positionals: ["path"], help: "Import people from a local .vcf file into the contact store" },
  { command: "style-profile", tool: "get_style_profile", positionals: [], help: "How you write, from your sent mail: language, greeting, closing, tone (--args '{\"recipient\":\"pat@client.example\",\"refresh\":true}')" },
  { command: "get-brief", tool: "get_brief", positionals: [], help: "(tool form; see also `brief`)" },
  { command: "autoresponder", tool: "get_autoresponder", positionals: [], help: "Show the automatic reply of an address (--account)" },
  { command: "set-autoresponder", tool: "set_autoresponder", positionals: [], help: "Set up or switch off the automatic reply of an address (--enabled, --body, --subject, --startsAt, --endsAt, --outgoingNote, --mode, --timezone, --rules, --confirmed)" },
  { command: "list-grants", tool: "list_grants", positionals: [], help: "(tool form; see also `grant-list`)" },
  { command: "events", tool: "get_events", positionals: [], help: "What happened while nobody asked: new mail, snoozes, reminders, sends, rules, plans (--args '{\"sinceCursor\":\"<nextCursor>\",\"types\":[\"mail\"],\"limit\":50}')" },
  { command: "list-templates", tool: "list_templates", positionals: [], help: "List saved email templates" },
  { command: "get-template", tool: "get_template", positionals: ["id"], help: "Get a saved template by id" },
  { command: "delete-template", tool: "delete_template", positionals: ["id"], help: "Delete a saved template" },
  { command: "render-template", tool: "render_template", positionals: ["id"], help: "Render a template ({{var}} substitution via --args '{\"variables\":{...}}')" },
  { command: "delete-email", tool: "delete_email", positionals: ["emailId"], help: "Permanently delete (tool form; see also `delete`)" },
  { command: "update-message-labels", tool: "update_message_labels", positionals: ["emailId"], help: "Add/remove Proton labels on one message" },
  { command: "update-message-flags", tool: "update_message_flags", positionals: ["emailId"], help: "Add/remove IMAP flags on one message" },
  { command: "count-messages", tool: "count_messages", positionals: [], help: "Count messages matching live IMAP search criteria" },
  { command: "bulk-update-flags", tool: "bulk_update_flags", positionals: [], help: "Add/remove IMAP flags on multiple messages" },
  { command: "bulk-update-labels", tool: "bulk_update_labels", positionals: [], help: "Add/remove Proton labels on multiple messages" },
  { command: "top-senders", tool: "top_senders", positionals: [], help: "Top senders in a folder over a date range" },
  { command: "move-thread", tool: "move_thread", positionals: ["messageId", "destination"], help: "Move every message in a thread" },
  { command: "delete-thread", tool: "delete_thread", positionals: ["messageId"], help: "Delete every message in a thread" },
  { command: "flag-thread", tool: "flag_thread", positionals: ["messageId"], help: "Add/remove IMAP flags across a thread" },
  { command: "create-label", tool: "create_label", positionals: ["name"], help: "Create a Proton label" },
  { command: "rename-label", tool: "rename_label", positionals: ["name", "newName"], help: "Rename a Proton label" },
  { command: "delete-label", tool: "delete_label", positionals: ["name"], help: "Delete a Proton label" },
  { command: "get-connection-status", tool: "get_connection_status", positionals: [], help: "(tool form; see also `connection-status`)" },
  { command: "list-accounts", tool: "list_accounts", positionals: [], boolFlags: ["checkConnections"], help: "List the configured Proton addresses with each one's connection status and index freshness (multi-account setups; pass --checkConnections to verify live)" },
  { command: "get-runtime-status", tool: "get_runtime_status", positionals: [], help: "(tool form; see also `runtime-status`)" },
  { command: "run-doctor", tool: "run_doctor", positionals: [], help: "Full production health check (tool form; see also `doctor`)" },
  { command: "run-background-sync", tool: "run_background_sync", positionals: [], help: "Trigger the configured background sync cycle now" },
  { command: "sync-emails", tool: "sync_emails", positionals: [], help: "(tool form; see also `sync`)" },
  { command: "get-index-status", tool: "get_index_status", positionals: [], help: "(tool form; see also `index-status`)" },
  { command: "search-indexed-emails", tool: "search_indexed_emails", positionals: [], help: "(tool form; see also `search`)" },
  { command: "get-labels", tool: "get_labels", positionals: [], help: "(tool form; see also `labels`)" },
  { command: "get-threads", tool: "get_threads", positionals: [], help: "(tool form; see also `threads`)" },
  { command: "get-inbox-digest", tool: "get_inbox_digest", positionals: [], help: "(tool form; see also `digest`)" },
  { command: "get-follow-up-candidates", tool: "get_follow_up_candidates", positionals: [], help: "(tool form; see also `followups`)" },
  { command: "list-attachments", tool: "list_attachments", positionals: ["emailId"], help: "(tool form; see also `attachments`)" },
  { command: "get-attachment-content", tool: "get_attachment_content", positionals: ["emailId", "attachmentId"], help: "Fetch attachment metadata/base64" },
  { command: "get-attachment-text", tool: "get_attachment_text", positionals: ["emailId", "attachmentId"], help: "Extract text from a text-like attachment" },
  { command: "save-attachments", tool: "save_attachments", positionals: ["emailId"], help: "Save all attachments from an email to disk" },
  { command: "save-attachment", tool: "save_attachment", positionals: ["emailId", "attachmentId"], help: "Save one attachment to disk" },
  { command: "export-email", tool: "export_email", positionals: ["emailId"], valueFlags: ["format"], boolFlags: ["thread"], help: "Save a message to disk: raw .eml, or --format html|pdf to print (--thread: the whole conversation)" },
  { command: "import-email", tool: "import_email", positionals: [], fileFieldBase64: "rawBase64", help: "Import a .eml message via IMAP APPEND (--file <path.eml>)" },
  { command: "clear-index", tool: "clear_index", positionals: [], help: "Delete the local SQLite mailbox index" },
  { command: "get-audit-logs", tool: "get_audit_logs", positionals: [], help: "Recent write-operation audit log entries" },
  { command: "verify-audit-log", tool: "verify_audit_log", positionals: [], help: "Check the audit log hash chain and print its head hash" },
];

async function runToolOnlyCommand(entry: ToolOnlyCommand, parsed: ParsedCliArgs): Promise<void> {
  const wantJson = isTruthyFlag(parsed.flags.json);
  const args: Record<string, unknown> = {};
  entry.positionals.forEach((field, index) => {
    const value = parsed.positionals[index];
    if (value === undefined) {
      throw new Error(`${entry.command} requires: ${entry.positionals.join(", ")}`);
    }
    args[field] = value;
  });

  if (entry.fileField || entry.fileFieldBase64) {
    const filePath = getStringFlag(parsed.flags, "file");
    if (filePath) {
      if (entry.fileFieldBase64) {
        args[entry.fileFieldBase64] = (await readFile(filePath)).toString("base64");
      } else if (entry.fileField) {
        args[entry.fileField] = await readFile(filePath, "utf8");
      }
    }
  }

  for (const flag of entry.boolFlags ?? []) {
    if (isTruthyFlag(parsed.flags[flag])) args[flag] = true;
  }
  for (const flag of entry.valueFlags ?? []) {
    const value = getStringFlag(parsed.flags, flag);
    if (value !== undefined) args[flag] = value;
  }

  Object.assign(args, (await parseToolArgs(parsed)) ?? {});

  const requiredFileField = entry.fileFieldBase64 ?? entry.fileField;
  if (requiredFileField && args[requiredFileField] === undefined) {
    throw new Error(`${entry.command} requires --file <path>, or ${requiredFileField} via --args.`);
  }

  // Reading sent mail for the style profile is slow on a large mailbox and a command line has nothing to run it in the
  // background, so it waits for the whole build.
  const slow = entry.tool === "get_style_profile";
  if (slow && args.waitSeconds === undefined) args.waitSeconds = 280;
  await askDownloadFolderAtTerminal(entry.tool, args);
  await withMcpClient(async (client) => {
    const result = await client.callTool({ name: entry.tool, arguments: args }, undefined, slow ? { timeout: 290_000 } : undefined);
    printToolCallResult(result as Record<string, unknown>, wantJson);
  });
}

async function runClaude(parsed: ParsedCliArgs): Promise<void> {
  switch (parsed.subcommand) {
    case "setup":
      await runClaudeDesktopSetupWizard({ skipCheck: isTruthyFlag(parsed.flags["no-check"]), diagnose: diagnoseConnectionFailure });
      return;
    case "install":
    case "update": {
      const result = await installClaudeDesktopConfig();
      process.stdout.write(json(printableInstallResult(result)));
      return;
    }
    case "check":
    case "doctor": {
      const result = await getClaudeDesktopInstallStatus();
      process.stdout.write(json(result));
      return;
    }
    default:
      throw new Error("claude requires one of: setup, install, update, check, doctor");
  }
}

function printCommandHelp(command: string | undefined): void {
  if (!command) {
    printHelp();
    return;
  }
  const text = commandHelpText(command);
  if (!text) {
    throw new Error(`Unknown command: ${command}`);
  }
  process.stdout.write(text);
}

export async function main(): Promise<void> {
  if (process.argv.length === 3 && process.argv[2] === "mcp") return startServer();
  const parsed = parseCliArgs(process.argv.slice(2));

  // --version is parsed as a flag by the arg parser, not a positional command
  if (parsed.flags["version"] || parsed.flags["v"]) {
    process.stdout.write(`proton-mail-bridge-client ${await getPkgVersion()}\n`);
    return;
  }

  // --help / -h anywhere prints help and returns: nothing below runs, nothing connects.
  if (parsed.flags["help"]) {
    printCommandHelp(parsed.command === "help" ? parsed.positionals[0] : parsed.command);
    return;
  }

  assertKnownFlags(parsed);
  validateArguments(parsed);

  switch (parsed.command) {
    case "help":
      printCommandHelp(parsed.positionals[0]);
      return;
    case "completion":
      process.stdout.write(completionScript(parsed.positionals[0] ?? ""));
      return;
    case "schedule":
      process.stdout.write(scheduleText(parsed));
      return;
    case "-v":
    case "version": {
      const current = await getPkgVersion();
      process.stdout.write(`proton-mail-bridge-client ${current}\n`);
      if (isTruthyFlag(parsed.flags.check)) {
        const update = await checkForUpdate(current);
        process.stdout.write(
          update.error
            ? `Could not check for updates: ${update.error}\n`
            : update.newer
              ? `A newer release is available: ${update.latest} (${update.releaseUrl}). Update with: npm install -g proton-mail-bridge-client\n`
              : "You are on the latest release.\n",
        );
      }
      return;
    }
    case "setup-attachments":
      await runSetupAttachments(parsed);
      return;
    case "setup-claude-desktop":
      await runClaudeDesktopSetupWizard({ skipCheck: isTruthyFlag(parsed.flags["no-check"]), diagnose: diagnoseConnectionFailure });
      return;
    case "status":
      await runStatus(parsed);
      return;
    case "doctor":
      await runDoctor(parsed);
      return;
    case "connection-status":
      await runConnectionStatus(parsed);
      return;
    case "report":
      await runReport();
      return;
    case "runtime-status":
      await runRuntimeStatus(parsed);
      return;
    case "sync":
      await runSync(parsed);
      return;
    case "index-status":
      await runIndexStatus(parsed);
      return;
    case "folders":
      await runFolders(parsed);
      return;
    case "create-folder":
      await runCreateFolder(parsed);
      return;
    case "rename-folder":
      await runRenameFolder(parsed);
      return;
    case "delete-folder":
      await runDeleteFolder(parsed);
      return;
    case "empty-folder":
      await runEmptyFolder(parsed);
      return;
    case "labels":
      await runLabels(parsed);
      return;
    case "threads":
      await runThreads(parsed);
      return;
    case "brief":
      await runBrief(parsed);
      return;
    case "digest":
      await runDigest(parsed);
      return;
    case "followups":
      await runFollowups(parsed);
      return;
    case "drafts":
      await runDrafts(parsed);
      return;
    case "attachments":
      await runAttachments(parsed);
      return;
    case "search":
      await runSearch(parsed);
      return;
    case "read":
      await runRead(parsed);
      return;
    case "move":
      await runMove(parsed);
      return;
    case "archive":
      await runArchive(parsed);
      return;
    case "trash":
      await runTrash(parsed);
      return;
    case "restore":
      await runRestore(parsed);
      return;
    case "mark-read":
      await runMarkRead(parsed);
      return;
    case "star":
      await runStar(parsed);
      return;
    case "delete":
      await runDelete(parsed);
      return;
    case "send":
      await runSend(parsed);
      return;
    case "reply":
      await runReply(parsed);
      return;
    case "forward":
      await runForward(parsed);
      return;
    case "emails":
      await runEmails(parsed);
      return;
    case "thread":
      await runThread(parsed);
      return;
    case "thread-brief":
      await runThreadBrief(parsed);
      return;
    case "actionable":
      await runActionable(parsed);
      return;
    case "document-threads":
      await runDocumentThreads(parsed);
      return;
    case "meeting-context":
      await runMeetingContext(parsed);
      return;
    case "thread-action":
      await runThreadAction(parsed);
      return;
    case "batch":
      await runBatch(parsed);
      return;
    case "bulk-delete":
      await runBulkDelete(parsed);
      return;
    case "bulk-move":
      await runBulkMove(parsed);
      return;
    case "stats":
      await runStats(parsed);
      return;
    case "analytics":
      await runAnalytics(parsed);
      return;
    case "folder-stats":
      await runFolderStats(parsed);
      return;
    case "contacts":
      await runContacts(parsed);
      return;
    case "volume-trends":
      await runVolumeTrends(parsed);
      return;
    case "watch":
      await runWatch(parsed);
      return;
    case "clear-cache":
      await runClearCache(parsed);
      return;
    case "get-logs":
      await runGetLogs(parsed);
      return;
    case "notify":
      await runNotify(parsed);
      return;
    case "test-email":
      await runTestEmail(parsed);
      return;
    case "draft-create":
      await runDraftCreate(parsed);
      return;
    case "draft-read":
      await runDraftRead(parsed);
      return;
    case "draft-update":
      await runDraftUpdate(parsed);
      return;
    case "draft-reply":
      await runDraftReply(parsed);
      return;
    case "draft-forward":
      await runDraftForward(parsed);
      return;
    case "draft-sync":
      await runDraftSync(parsed);
      return;
    case "draft-send":
      await runDraftSend(parsed);
      return;
    case "draft-delete":
      await runDraftDelete(parsed);
      return;
    case "remote-drafts":
      await runRemoteDrafts(parsed);
      return;
    case "draft-thread-reply":
      await runDraftThreadReply(parsed);
      return;
    case "grant-create":
      await runGrantCreate(parsed);
      return;
    case "grant-list":
      await runGrantList(parsed);
      return;
    case "grant-revoke":
      await runGrantRevoke(parsed);
      return;
    case "tools":
      await runTools(parsed);
      return;
    case "tool":
      await runTool(parsed);
      return;
    case "claude":
      await runClaude(parsed);
      return;
    default: {
      const toolOnly = TOOL_ONLY_COMMANDS.find((entry) => entry.command === parsed.command);
      if (toolOnly) {
        await runToolOnlyCommand(toolOnly, parsed);
        return;
      }
      throw new Error(`Unknown command: ${parsed.command}`);
    }
  }
}

// The path of this Node and of this CLI that a scheduler job should hold: the link on PATH when there is one
// (Homebrew's /opt/homebrew/bin/node), because the real path carries the version and breaks on an upgrade.
function pathDirectories(): string[] {
  return (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
}

function stableAlias(target: string, names: string[], access: number): string {
  return (
    findStableAlias({
      target,
      names,
      dirs: pathDirectories(),
      realpath: (path) => realpathSync(path),
      isExecutable: (path) => {
        accessSync(path, access);
        return true;
      },
      separator: process.platform === "win32" ? "\\" : "/",
    }) ?? target
  );
}

function stableNodePath(): string {
  return stableAlias(process.execPath, process.platform === "win32" ? ["node.exe"] : ["node"], fsConstants.X_OK);
}

function stableScriptPath(): string {
  const script = fileURLToPath(import.meta.url);
  // On Windows the bin entry is a .cmd shim, which node cannot run as a script.
  // Node only has to read the script, so readable is enough (a checkout's dist/cli.js has no execute bit).
  return process.platform === "win32" ? script : stableAlias(script, ["proton-mail-bridge-client"], fsConstants.R_OK);
}

// `schedule`: builds the text only; nothing is installed or written.
function scheduleText(parsed: ParsedCliArgs): string {
  const { hour, minute } = parseTimeOfDay(getStringFlag(parsed.flags, "at") ?? "08:00");
  const requested = getStringFlag(parsed.flags, "system");
  if (requested !== undefined && !SCHEDULER_SYSTEMS.includes(requested as SchedulerSystem)) {
    throw new CliUsageError(`--system must be one of: ${SCHEDULER_SYSTEMS.join(", ")} (got "${requested}").`);
  }
  const system = (requested as SchedulerSystem | undefined) ?? defaultSchedulerSystem(process.platform);
  const job = getStringFlag(parsed.flags, "job") ?? "digest";
  if (job !== "digest" && job !== "brief") throw new CliUsageError(`--job must be digest or brief (got "${job}").`);
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "~";
  const output = getStringFlag(parsed.flags, "output") ?? `${optionalPathEnv("PROTONMAIL_DATA_DIR") || `${home}/.proton-mail-bridge-client`}/proton-mail-brief.txt`;
  const passwordFile = getStringFlag(parsed.flags, "password-file") ?? `${home}/.proton-mail-bridge-password`;
  const result = buildSchedule({
    job,
    system,
    hour,
    minute,
    node: stableNodePath(),
    script: stableScriptPath(),
    output,
    username: process.env.PROTONMAIL_USERNAME?.trim() || "you@proton.me",
    passwordFile,
  });
  const lines = [
    result.body,
    "",
    ...(result.file ? [`# ${result.file.path}`, result.file.content] : []),
    "Before you switch it on:",
    `  1. Put your Bridge password in ${passwordFile} (one line) and restrict it: chmod 600 ${passwordFile}`,
    `  2. Check the username in the definition above (${process.env.PROTONMAIL_USERNAME ? "taken from PROTONMAIL_USERNAME" : "replace you@proton.me"}).`,
    "",
    "Switch on:",
    ...result.enable.map((command) => `  ${command}`),
    "",
    "Switch off:",
    ...result.disable.map((command) => `  ${command}`),
    "",
  ];
  return lines.join("\n");
}

// A reader that closed the pipe early reports EPIPE on Linux and Windows; macOS reports the same thing as ENOTCONN
// when the socket behind the pipe is already gone.
export function isClosedPipeError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPIPE" || code === "ENOTCONN";
}

const isDirectExecution = isMainModule(import.meta.url);

if (isDirectExecution) {
  // `proton-mail-bridge ... | head` closes the pipe early: that is the reader's choice, not an
  // error, so leave quietly. Anything else on stdout is still fatal.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (isClosedPipeError(error)) {
      process.exit(0);
    }
    throw error;
  });
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(error instanceof CliUsageError ? 2 : 1);
  });
}
