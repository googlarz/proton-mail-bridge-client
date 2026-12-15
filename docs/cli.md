# CLI reference

Full command reference for the `proton-mail-bridge-client` CLI. See the [main README](../README.md) for install and setup.

```bash
proton-mail-bridge-client <command> [options]
```

The CLI is not limited by `PROTONMAIL_TOOLSET` or `PROTONMAIL_TOOL_TIER`: those tool profiles are for MCP clients, and the CLI's own server always uses the full toolset.

All commands support `--json` for machine-readable output, and `--help` (or `-h`) anywhere on the
command line to print that command's usage without running it or connecting to Bridge:

```bash
proton-mail-bridge-client clear-index --help
proton-mail-bridge-client help bulk-delete
proton-mail-bridge-client version
```

## Argument syntax

- `--flag value` and `--flag=value` are equivalent. The `=` form splits at the first `=`, so
  `--body=a=b` passes `a=b`.
- A value that starts with `--` must use the `=` form (`--body="--- signature"`) or come after a
  bare `--`. Otherwise it is read as the next flag.
- A bare `--` ends option parsing: everything after it is a plain argument, even if it looks like
  a flag (`search -- --odd-term`).
- An empty value is a value: `--subject=` and `--subject ""` pass an empty string.
- Each flag may be given once; repeating a value flag is an error.
- Unknown flags are an error (exit code 2) that names the flag and lists the valid ones, rather
  than being ignored. Run `<command> --help` to see them.
- Numeric flags (`--limit`, `--offset`, `--days`, `--timeout`, `--max`, `--undo-window`,
  `--age-hours`) take digits only; `5x`, `1.5` and `-1` are rejected.
- Bodies and notes are passed exactly as given. A piped body loses only its final newline.

## Exit codes

- `0`: success.
- `1`: the command failed, including a failed `doctor`, `connection-status`, `run-doctor` or
  `get-connection-status` check (Bridge unreachable or login rejected), and `batch` or
  `bulk-*` runs where at least one item failed. The JSON output is the same as on success, so
  scripts can parse it and still branch on the exit code.
- `2`: usage error: unknown or repeated flag, malformed number, or a `bulk-delete` / `bulk-move`
  without a filter.

```bash
proton-mail-bridge-client doctor && proton-mail-bridge-client sync
```

## Read

```bash
proton-mail-bridge-client emails --folder INBOX --limit 25
proton-mail-bridge-client read INBOX::25642
proton-mail-bridge-client search "invoice" --limit 10
proton-mail-bridge-client search --live --from openai.com
proton-mail-bridge-client attachments INBOX::25642
proton-mail-bridge-client thread <threadId>
proton-mail-bridge-client folder-stats INBOX
proton-mail-bridge-client labels
proton-mail-bridge-client index-status
```

`read`, `attachments`, `search --live` and the single-message actions below call the same tool
handlers the MCP server uses, so an id prefixed with an account slug (`<slug>::INBOX::25642`,
see `list-accounts`) is routed to that account, and `PROTONMAIL_ALLOWED_ACTIONS` and
`PROTONMAIL_CONFIRM_DESTRUCTIVE` apply exactly as they do for Claude.

## Triage

```bash
proton-mail-bridge-client digest
proton-mail-bridge-client brief --sync --mark-seen --notify   # what changed since the last brief, as a notification
proton-mail-bridge-client threads "quarterly review"
proton-mail-bridge-client get-threads --args '{"folder":"Archive","limit":20}'   # threads with a message in one folder
proton-mail-bridge-client actionable
proton-mail-bridge-client followups
proton-mail-bridge-client thread-brief <threadId>
proton-mail-bridge-client document-threads --category invoice
proton-mail-bridge-client meeting-context alice@example.com
```

Every triage command above covers all configured accounts; add `--args '{"account":"work@example.com"}'` (or the account slug) to the tool forms to look at one.

### Reply reminders

Ask to be told when a message goes unanswered by a date. A reminder is a local note; its state (waiting, due, answered) is worked out from the local index each time you look, and a later message in the thread from one of the people you wrote to settles it (a message from anyone else does not). Due reminders also appear in `digest`.

```bash
proton-mail-bridge-client set-reply-reminder Sent::5195::f6a63249 --args '{"afterDays":5,"note":"ask about the budget"}'
proton-mail-bridge-client list-reply-reminders                  # waiting and due, due first
proton-mail-bridge-client list-reply-reminders --args '{"status":"all"}'
proton-mail-bridge-client cancel-reply-reminder <id>
```

## Compose & send

```bash
proton-mail-bridge-client send --to bob@example.com --subject "Hey" --body "Hello"
echo "Hello" | proton-mail-bridge-client send --to bob@example.com --subject "Hey"

# Queue with an undo window instead of sending immediately (overrides
# PROTONMAIL_SEND_DELAY_SECONDS for this one send; 0 forces immediate send
# even if the server has a default window configured)
proton-mail-bridge-client send --to bob@example.com --subject "Hey" --body "Hello" --undo-window 10

# A queued send only fires while an MCP server is running against the same
# data directory — a plain CLI invocation exits right after queuing, so
# without --wait it won't deliver on its own. --wait keeps this command
# open (polling) until the send actually fires or is canceled elsewhere.
proton-mail-bridge-client send --to bob@example.com --subject "Hey" --body "Hello" --undo-window 10 --wait

proton-mail-bridge-client reply INBOX::25642 --body "On it."
proton-mail-bridge-client reply INBOX::25642 --reply-all --body "On it."
proton-mail-bridge-client forward INBOX::25642 --to carol@example.com
```

### Attaching files

`--attach <file>` adds a file from disk to `send`, `reply`, `forward`, `draft-create`, `draft-update`, `draft-reply`, `draft-forward` and `draft-thread-reply`. It may be repeated (up to 20 files), and is the `attachmentPaths` argument of the tools.

```bash
proton-mail-bridge-client send --to bob@example.com --subject "Report" --body "Attached." --attach ~/Mail/out/report.pdf --attach ./figures.zip
proton-mail-bridge-client send --to bob@example.com --subject "Report" --body "Attached." --attach report.pdf --dry-run   # lists name, size and path, sends nothing
```

- A relative path is taken from the folder you ran the command in and made absolute before it is sent to the server. The file must be inside `PROTONMAIL_ALLOW_ATTACH_DIR` (set it with `setup-attachments` below, or in the environment of the server the CLI starts; without it the command fails and says so); symbolic links are refused.
- All attachments of one message together are limited to 25 MB (`PROTONMAIL_MAX_ATTACHMENT_BYTES`). A bigger file fails before anything is sent, with the way around it: the assistant is told to ask you first, then use the Proton Drive MCP to upload the file and send a link (or offer to help you install it if it is missing; see "Large files and Proton Drive" in the README).
- With `PROTONMAIL_APPROVAL` on, or after a message that looks like an attempt to steer an AI was read, the draft commands also need `--confirmed` when they use `--attach`. `draft-update --attach` adds to the draft's attachments; attaching the same file again replaces its earlier copy.
- To save everything of a conversation for an upload to Drive: `proton-mail-bridge-client save-attachments --args '{"threadId":"<threadId>"}'` writes the files into one folder under `PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR` as `<yyyy-mm-dd>_<sender>_<name>` and prints each file's path, size and sha256.

### Choosing the attachment folder

```bash
proton-mail-bridge-client setup-attachments [--dir <path>]
```

Asks you, at a terminal, which one local folder the assistant may attach files from. It suggests a folder named `Mail` or `Shared` inside your Proton Drive sync folder (found if present; not `Public`, which is not known to be publicly shared) and a dedicated plain folder; you pick a number or type a full path (`--dir` is the first answer, still checked). The folder is created with mode 0700 if missing and must be an absolute path that is not your home directory (or above it), not a filesystem root, not this server's data directory (or a link into it), not `~/.ssh`, `~/.gnupg`, `~/.aws` or `~/.config` (nor inside them), not the Claude Desktop configuration folder (nor a folder containing it) and not this program's own install folder. The server applies the same rules at start to `PROTONMAIL_ALLOW_ATTACH_DIR`, wherever it was set, and refuses to start on a folder that breaks them. If a folder is already set, the command asks `[y/N]` before replacing it (there is no `--yes`: it only runs at a terminal). Everything inside it, dotfiles included, can then be attached, and the command says so. It writes `PROTONMAIL_ALLOW_ATTACH_DIR` into the Claude Desktop config (and `PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR` only if that one is unset and you answer yes), with the same backup and atomic write as the installer, and tells you to restart Claude Desktop. It needs an interactive terminal and an existing install (`setup-claude-desktop`, whose last step offers the same question); a script or the assistant cannot answer for you, and there is no assistant tool that sets this folder.

`status` and `doctor` also print a heuristic line "Proton Drive MCP: found / not found". It reads only the Claude Desktop config, the Claude Extensions folder and `~/.claude.json`, and matches a server by its name or by the `proton-drive-mcp` package it starts; "not found" never means absent.

### Calendar invitations

Answer an invitation in a message. `respond-to-invite` reads the invitation, then sends the organizer a calendar reply from the account that holds the message (or the account the invitation names, when that is exactly one of yours), and warns when the organizer is not the sender of the message; `--args '{"dryRun":true}'` shows who would be answered and what the reply says without sending. It follows the same send settings as `reply`.

```bash
proton-mail-bridge-client respond-to-invite INBOX::25642 accept
proton-mail-bridge-client respond-to-invite INBOX::25642 decline --args '{"comment":"Out that week"}'
proton-mail-bridge-client respond-to-invite INBOX::25642 tentative --args '{"dryRun":true}'
```

## Mailbox actions

```bash
proton-mail-bridge-client move INBOX::25642 Folders/Archive
proton-mail-bridge-client archive INBOX::25642
proton-mail-bridge-client trash INBOX::25642
proton-mail-bridge-client restore Trash::25642
proton-mail-bridge-client mark-read INBOX::25642
proton-mail-bridge-client mark-read INBOX::25642 --unread
proton-mail-bridge-client star INBOX::25642
proton-mail-bridge-client delete INBOX::25642
proton-mail-bridge-client batch archive INBOX::100,INBOX::101,INBOX::102
proton-mail-bridge-client thread-action <threadId> archive
```

### Bulk actions by filter

`bulk-delete` and `bulk-move` act on every message in a folder that matches the filters
`--from`, `--subject`, `--since` and `--before`. `--since` and `--before` are both inclusive: a date
means the whole day (`--before 2025-01-01` includes 1 January), and a date or time without a UTC
offset is this computer's local time. At least one filter is required (exit code 2
otherwise, since an empty filter would match the whole folder). Preview with `--dry-run` first.
`bulk-delete` moves to Trash unless `--permanent` is given (which needs `--confirmed` when
`PROTONMAIL_CONFIRM_DESTRUCTIVE` is on); `--max` caps the batch size. Exits 1 if any message failed.

```bash
proton-mail-bridge-client bulk-delete --from newsletter@example.com --before 2025-01-01 --dry-run
proton-mail-bridge-client bulk-delete --from=newsletter@example.com --before=2025-01-01
proton-mail-bridge-client bulk-move Folders/Receipts --subject receipt --folder INBOX --dry-run
```

## Folders & labels

```bash
proton-mail-bridge-client folders
proton-mail-bridge-client create-folder Folders/Receipts
proton-mail-bridge-client rename-folder Folders/Receipts Folders/Bills
proton-mail-bridge-client delete-folder Folders/Bills
proton-mail-bridge-client empty-folder Trash --confirmed
```

`trash`, `delete`, `delete-folder` and `empty-folder` follow `PROTONMAIL_APPROVAL`: with `require`
they are refused, since the command line cannot show you the question.
`empty-folder` permanently deletes every message in the folder and only runs when
`PROTONMAIL_ALLOW_EMPTY_FOLDER=true` and `--confirmed` is given; without `--confirmed` it returns
a preview.

## Drafts

```bash
proton-mail-bridge-client drafts
proton-mail-bridge-client draft-create --to bob@example.com --subject "Draft" --body "..."
proton-mail-bridge-client draft-read <id>
proton-mail-bridge-client draft-update <id> --subject "Updated subject"
proton-mail-bridge-client draft-reply INBOX::25642 --body "Will do."
proton-mail-bridge-client draft-forward INBOX::25642 --to carol@example.com
proton-mail-bridge-client draft-thread-reply <threadId> --body "Thanks, all."
proton-mail-bridge-client draft-sync <id>
proton-mail-bridge-client draft-send <id>
proton-mail-bridge-client draft-delete <id>
proton-mail-bridge-client remote-drafts
```

## Analytics & diagnostics

```bash
proton-mail-bridge-client stats
proton-mail-bridge-client analytics
proton-mail-bridge-client contacts
proton-mail-bridge-client volume-trends --days 14
proton-mail-bridge-client watch --timeout 30
proton-mail-bridge-client test-email you@example.com
proton-mail-bridge-client doctor                       # every configured account; --account <slug|address> for one
proton-mail-bridge-client doctor --check-updates         # also asks the npm registry whether a newer release exists
proton-mail-bridge-client version --check                # same lookup, on its own; nothing is contacted unless you ask
proton-mail-bridge-client report                         # diagnostic summary for a bug report: versions, system, connection modes, flags; no passwords, addresses masked
proton-mail-bridge-client status
proton-mail-bridge-client connection-status
proton-mail-bridge-client runtime-status                # per account, with each account's background sync; --account for one
proton-mail-bridge-client get-logs --limit 50 --level error
proton-mail-bridge-client clear-cache
proton-mail-bridge-client sync --folder INBOX --limit 150

# --full also detects and prunes messages no longer in this folder (moved,
# archived, trashed, or deleted by any client) — the default incremental sync
# only ever adds/updates messages, so a trashed email can keep showing up in
# search/digest/thread results indefinitely without this. Sync each folder
# you want cleaned up.
proton-mail-bridge-client sync --folder INBOX --full
```

## Scheduled digest

`schedule` prints what your system's own scheduler needs to run `digest` every day, and the commands to switch it on and off. It installs nothing and writes nothing.

```bash
proton-mail-bridge-client schedule                       # 08:00, for your system (launchd, systemd or Windows tasks)
proton-mail-bridge-client schedule --at 07:30 --system cron --output ~/brief.txt
proton-mail-bridge-client schedule --job brief --at 08:00      # the brief as a notification, moving its since mark each day
```

| Flag | Meaning |
|---|---|
| `--at HH:MM` | Time of day, 24-hour (default `08:00`) |
| `--system` | `launchd` (macOS default), `systemd` (Linux default), `cron`, `schtasks` (Windows default) |
| `--output <file>` | Where each run writes the digest (default `~/proton-mail-brief.txt`) |
| `--password-file <file>` | A file holding your Bridge password, mode 600 (default `~/.proton-mail-bridge-password`) |

The password is never written into the scheduler definition: the job reads it from the file through `PROTONMAIL_PASSWORD_FILE`. The job uses absolute paths to this Node and this CLI, so a scheduler's minimal `PATH` does not matter. Where a link on your `PATH` leads to the same file (Homebrew's `/opt/homebrew/bin/node`, an npm global's `proton-mail-bridge-client`), the definition holds that link, which survives an upgrade; the real path carries the version (`.../Cellar/node/26.11.1/bin/node`) and would not. A version manager such as nvm has no such link, so after switching the Node version, run `schedule` again.

## Shell completion

```bash
source <(proton-mail-bridge-client completion bash)     # bash
source <(proton-mail-bridge-client completion zsh)      # zsh, after compinit
proton-mail-bridge-client completion fish | source      # fish
```

Completes the command names and each command's flags. The scripts are generated from the same tables the parser uses, so they match the installed version. Put the line in your shell's startup file to keep it.

## Ambient notifications

Run as a background daemon — sends a system notification (macOS / Linux) whenever new mail arrives:

```bash
proton-mail-bridge-client notify                              # foreground (Ctrl+C to stop)
proton-mail-bridge-client notify &                            # background
proton-mail-bridge-client notify --folder INBOX --timeout 60  # custom folder and idle timeout
```

Each event is also written as a JSON line to stdout:

```json
{"event":"new_mail","folder":"INBOX","count":2,"at":"2026-05-18T14:32:01.000Z"}
```

Uses IMAP IDLE — no polling between events. Reconnects automatically on transient errors.

## Claude Desktop

```bash
proton-mail-bridge-client claude setup      # interactive setup wizard
proton-mail-bridge-client claude install    # install or update the Claude Desktop runtime
proton-mail-bridge-client claude update     # alias for install
proton-mail-bridge-client claude check      # integration status (alias: claude doctor)
proton-mail-bridge-client setup-claude-desktop   # the wizard, runnable from any install
```

## 1:1 tool commands

Every MCP tool has a dedicated CLI subcommand: either one of the friendlier
named commands above, or, for tools without a hand-tuned command, a command
matching the tool name (e.g. `snooze-email`, `create-template`,
`get-attachment-text`). Required fields are positional; anything else
(optional flags, arrays, nested objects) goes through `--args '{...}'` or
`--args-file <path>`, same as `tool` below. Run
`proton-mail-bridge-client help <command>` for one command's usage, or
`proton-mail-bridge-client help` for the full list.

### Sending and queued sends

```bash
proton-mail-bridge-client reply-to-email INBOX::123 "Sounds good, thanks!"
proton-mail-bridge-client reply-all-email INBOX::123 "Thanks, all."
proton-mail-bridge-client forward-email INBOX::123 carol@example.com
proton-mail-bridge-client schedule-draft <draftId> 2026-01-15T09:00:00.000Z
proton-mail-bridge-client list-scheduled-sends
proton-mail-bridge-client cancel-send <id>
proton-mail-bridge-client list-drafts
proton-mail-bridge-client unsubscribe-info INBOX::123
proton-mail-bridge-client unsubscribe-sender INBOX::123 --args '{"confirmed":true}'
```

### Reading and searching (tool forms)

```bash
proton-mail-bridge-client get-email-by-id INBOX::123
proton-mail-bridge-client get-emails-by-ids INBOX::1,INBOX::2
proton-mail-bridge-client search-emails --args '{"from":"stripe.com","limit":5}'
proton-mail-bridge-client search-indexed-emails --args '{"query":"invoice"}'
proton-mail-bridge-client count-messages --args '{"folder":"INBOX","from":"stripe.com"}'
proton-mail-bridge-client top-senders --args '{"folder":"INBOX","limit":10}'
proton-mail-bridge-client get-folders
proton-mail-bridge-client sync-folders
proton-mail-bridge-client get-labels
proton-mail-bridge-client get-threads
proton-mail-bridge-client get-inbox-digest
proton-mail-bridge-client get-brief
proton-mail-bridge-client plan-inbox
proton-mail-bridge-client style-profile --args '{"recipient":"pat@client.example"}'
proton-mail-bridge-client find-commitments
proton-mail-bridge-client set-commitment --args '{"text":"send the offer","direction":"mine","due":"2026-11-05"}'
proton-mail-bridge-client commitments
proton-mail-bridge-client approve-plan plan-1a2b3c4d --args '{"exclude":[3]}'
proton-mail-bridge-client plans                                # stored plans, which still hold undo data, the cap and slots left
proton-mail-bridge-client undo-plan plan-1a2b3c4d
proton-mail-bridge-client define-category Receipts --args '{"keywords":["invoice","receipt"],"label":"Receipts"}'
proton-mail-bridge-client categories
proton-mail-bridge-client categorize-inbox                     # a preview; --args '{"dryRun":false}' makes a plan for approve-plan
proton-mail-bridge-client correct-category INBOX::123 Receipts
proton-mail-bridge-client get-follow-up-candidates
proton-mail-bridge-client find-contact "Pat"                   # a person by name or address: addresses, tags, notes, counts, last subjects
proton-mail-bridge-client resolve-recipient "Maćka"            # who a name, nickname or mistyped address means, among your saved contacts only: candidates with confidence; never picks one for you
proton-mail-bridge-client set-contact pat@client.example --args '{"addTags":["vip"]}'
proton-mail-bridge-client set-contact pat@client.example --args '{"aliases":["Patrick","Paddy"]}'   # nicknames for resolve-recipient and find-contact; [] clears them
proton-mail-bridge-client set-contact pat@client.example --args '{"mergeWith":"pat@home.example"}'
proton-mail-bridge-client set-contact pat@home.example --args '{"unmerge":true}'
proton-mail-bridge-client import-contacts ~/contacts.vcf       # a local .vcf file; fills only what is not set, tags are never imported
```

### Actions on one message (tool forms)

```bash
proton-mail-bridge-client mark-email-read INBOX::123
proton-mail-bridge-client star-email INBOX::123
proton-mail-bridge-client move-email INBOX::123 Folders/Archive
proton-mail-bridge-client archive-email INBOX::123
proton-mail-bridge-client trash-email INBOX::123
proton-mail-bridge-client restore-email Trash::123
proton-mail-bridge-client delete-email INBOX::123 --args '{"confirmed":true}'
proton-mail-bridge-client update-message-labels INBOX::123 --args '{"labelsToAdd":["Receipts"]}'
proton-mail-bridge-client update-message-flags INBOX::123 --args '{"flagsToAdd":["\\Flagged"]}'
```

### Snooze

```bash
proton-mail-bridge-client snooze-email INBOX::123 2026-01-15T09:00:00.000Z
proton-mail-bridge-client list-snoozed
proton-mail-bridge-client cancel-snooze <id>
```

### Templates

```bash
proton-mail-bridge-client create-template welcome "Welcome, {{firstName}}!" "Hi {{firstName}}, thanks for joining."
proton-mail-bridge-client suggest-rules --days 90              # scan the index and PROPOSE rules; changes nothing
proton-mail-bridge-client rules                                # rules, waiting proposals and what the rules did
proton-mail-bridge-client set-rule --proposalId p-1a2b3c4d5e   # accept a proposal as a rule
proton-mail-bridge-client set-rule --name "Boss to phone" --when '{"from":["boss@example.com"]}' --actions '{"forwardTo":["me@elsewhere.example"]}' --confirmed true
proton-mail-bridge-client apply-rules                          # preview of the rules on mail already in the index
proton-mail-bridge-client apply-rules --dryRun false --limit 100
proton-mail-bridge-client export-sieve                         # the rules as a Sieve script for Proton's filters, plus what could not be expressed
proton-mail-bridge-client export-sieve --ruleId r-1a2b3c       # one rule only
proton-mail-bridge-client delete-rule p-1a2b3c4d5e             # delete a rule, or dismiss a proposal for good
proton-mail-bridge-client preview-autoresponder --account work@example.com --days 3      # what it would do with recent mail, without doing it
proton-mail-bridge-client autoresponder --account work@example.com            # show the automatic reply of an address
proton-mail-bridge-client set-autoresponder --account work@example.com --enabled true --confirmed true --body 'Away until 4 January' --startsAt 2026-12-24 --endsAt 2027-01-04
proton-mail-bridge-client list-templates
proton-mail-bridge-client get-template <id>
proton-mail-bridge-client render-template <id> --args '{"variables":{"firstName":"Alex"}}'
proton-mail-bridge-client delete-template <id>
```

### Many messages and threads

`bulk-update-flags` and `bulk-update-labels` take their ids or match filter through `--args`; both
exit 1 if any message failed.

```bash
proton-mail-bridge-client bulk-update-flags --args '{"emailIds":["INBOX::1","INBOX::2"],"flagsToAdd":["\\Seen"]}'
proton-mail-bridge-client bulk-update-labels --args '{"emailIds":["INBOX::1"],"labelsToAdd":["Receipts"]}'
proton-mail-bridge-client move-thread <messageId> Folders/Archive
proton-mail-bridge-client delete-thread <messageId>
proton-mail-bridge-client flag-thread <messageId> --args '{"flagsToAdd":["\\Seen"]}'
```

### Labels

```bash
proton-mail-bridge-client create-label Receipts
proton-mail-bridge-client rename-label Receipts Bills
proton-mail-bridge-client delete-label Bills
```

### Attachments, import and export

```bash
proton-mail-bridge-client list-attachments INBOX::123
proton-mail-bridge-client get-attachment-content INBOX::123 <attachmentId>
proton-mail-bridge-client get-attachment-text INBOX::123 <attachmentId>
proton-mail-bridge-client save-attachment INBOX::123 <attachmentId> --args '{"outputPath":"/tmp/out"}'
proton-mail-bridge-client save-attachments INBOX::123 --args '{"outputPath":"/tmp/out"}'
proton-mail-bridge-client save-attachments --args '{"threadId":"imap:abc123","outputPath":"contracts"}'
proton-mail-bridge-client save-attachments --args '{"emailIds":["INBOX::123","INBOX::124"]}'
proton-mail-bridge-client export-email INBOX::123
proton-mail-bridge-client export-email INBOX::123 --format pdf --thread
proton-mail-bridge-client import-email --file message.eml
```

### Status, accounts and maintenance (tool forms)

```bash
proton-mail-bridge-client list-accounts --checkConnections
proton-mail-bridge-client get-connection-status
proton-mail-bridge-client get-runtime-status
proton-mail-bridge-client run-doctor
proton-mail-bridge-client run-background-sync
proton-mail-bridge-client sync-emails
proton-mail-bridge-client get-index-status
proton-mail-bridge-client get-audit-logs
proton-mail-bridge-client verify-audit-log                     # checks the hash chain and prints the head hash
proton-mail-bridge-client clear-index
```

`verify-audit-log` reads the audit log only. The server keeps the newest entry's hash in `audit.head`
next to `audit.log`, so cut-off or emptied logs fail verification; someone who can write both files
can still forge both (they sit in the same directory). Keep the head hash it prints somewhere other than this machine to
catch that. If `audit.head` is damaged, the next recorded entry rewrites it from the log, so a failure seen now can
disappear after the next append. An unreadable `audit.head` gives `ok: false` with reason `head-unreadable`.
See the README, "Audit log".

### Mailbox events

```bash
proton-mail-bridge-client events                               # the newest events (new mail, snoozes, reminders, sends, rules, plans)
proton-mail-bridge-client events --args '{"sinceCursor":"<nextCursor>","types":["mail"],"limit":50}'
```

`events` is the tool `get_events`. Pass the `nextCursor` of one call as `sinceCursor` of the next to get only
what is new. The log holds no message bodies; events with a sender or subject are marked `untrusted`. Events
are only recorded while a server (or background sync) runs. See the README, "Mailbox events".

### Delegation grants

Grants are made, listed and revoked on the command line only; there is no tool that creates or revokes one.
A server honours them only when started with `PROTONMAIL_DELEGATION=on`.

```bash
# Let the assistant send_email and reply_to_email to these recipients, up to 5 times, for 7 days
proton-mail-bridge-client grant-create --tools send_email,reply_to_email --recipients pat@client.example,@my-team.example --expires 7d --uses 5 --note "weekly report"
proton-mail-bridge-client grant-list                           # active grants (add --all for used up, expired and revoked ones)
proton-mail-bridge-client grant-revoke <id>                    # revoke at once
proton-mail-bridge-client list-grants                          # the read-only tool form, what the assistant itself can see
```

`grant-create` and `grant-revoke` require an interactive terminal (stdin and stdout) and a typed confirmation phrase
(the grant is shown first); from a script or a piped shell they refuse and change nothing. This stops a model that can
only run shell commands. It does **not** stop a model that can write files (`grants.json` is not signed) or drive a
pseudo-terminal, so grants are no protection against a model with file or shell access; a keychain-backed key is a
possible future step, not built. A `forward_email` grant lets the model forward any message of the account to the granted
recipients, i.e. the whole mailbox. `--expires` takes `30m`, `12h`, `7d` or a
timestamp (at most 30 days; without a UTC offset it is local time, and a bare date such as `2026-12-01` ends the
grant as that day starts); `--uses` is 1 to 50 (default 1); `--tools` is any of `send_email`,
`reply_to_email`, `reply_all_email`, `forward_email`, `send_draft`, `schedule_draft`; every To, Cc and Bcc
address of a send must match a recipient (an exact address or `@domain`). Use `--account` to choose the
account. See the README, "Delegation grants".

`clear-index` deletes the local SQLite index (it is rebuilt by the next sync); it never touches
mail on the server.

## MCP tool passthrough

Any MCP tool is also callable directly from the CLI by name — useful for
one-offs or tools you don't want a dedicated command name for:

```bash
proton-mail-bridge-client tools
proton-mail-bridge-client tool get_connection_status --json
proton-mail-bridge-client tool search_indexed_emails --args '{"query":"invoice","limit":3}'
```

## Pipe and script

```bash
# Morning digest to a file
proton-mail-bridge-client digest --json > ~/morning-mail.json

# Pull every email from a domain
proton-mail-bridge-client search --from stripe.com --json | jq '.[].subject'

# Pipe a script's output directly into an email
echo "Deploy complete on $(hostname) at $(date)" \
  | proton-mail-bridge-client send --to alerts@example.com --subject "Deploy done"

# Scheduled digest every weekday at 8am (cron)
0 8 * * 1-5 proton-mail-bridge-client digest >> ~/mail-log.txt

# Count unread in INBOX
proton-mail-bridge-client emails --folder INBOX --json | jq '[.[] | select(.isRead == false)] | length'
```
