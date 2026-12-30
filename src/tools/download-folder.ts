// Where saved files go when PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR is not set: the person is asked once, on the first save, and
// their answer is kept in the data directory. Only the person's answer (MCP elicitation, or the CLI's own terminal) sets it:
// there is deliberately no tool and no tool argument for it, so a prompt-injected message cannot choose where files are written.

import { mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { expandHome, protonDriveRoots, validateAttachmentsFolder } from "../scripts/attachments-folder.js";
import type { ProtonMailConfig, ProtonRuntimeConfig } from "../types/index.js";
import { clientCanElicit, DEFAULT_APPROVAL_TIMEOUT_SECONDS, type ElicitingServer } from "../utils/approval.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import { type AttachFolderPolicyContext, attachFolderProblem } from "../utils/attach-folder-policy.js";
import { attachFolderHelp, DEFAULT_DRIVE_FOLDER } from "../utils/attachment-files.js";
import { isPathInside } from "../utils/helpers.js";
import { optionalString } from "./args.js";

export const DOWNLOAD_FOLDER_FILE = "download-folder.json";
const SETTING = "PROTONMAIL_ALLOW_FILE_DOWNLOAD_DIR";
const MAX_ASKS = 3;
export const USE_PROPOSAL = "use the proposal";
export const OTHER_PATH = "other path";

export type DownloadFolderConfig = Pick<ProtonMailConfig, "dataDir" | "accounts" | "runtime">;

export interface DownloadFolderState {
  source: "environment" | "remembered" | "none";
  path?: string;
  /** Why a remembered folder is not used. */
  ignored?: string;
}

/** Whether this call writes a file to this computer. */
export function savesToDisk(name: string, args: Record<string, unknown>): boolean {
  return name === "save_attachment" || name === "save_attachments" || name === "export_email"
    || (name === "get_attachment_content" && Boolean(optionalString(args, "saveTo")));
}

const fromEnvironment = (runtime: ProtonRuntimeConfig): string | undefined => {
  const dir = runtime.allowFileDownloadDir;
  return dir?.trim() && dir !== runtime.rememberedDownloadDir ? dir.trim() : undefined;
};

// The rules of a configured download folder, plus the data directories: a remembered folder is never one, inside one or around one.
function policy(config: DownloadFolderConfig): AttachFolderPolicyContext {
  const claude = process.env.CLAUDE_DESKTOP_CONFIG_PATH?.trim();
  return {
    use: "save",
    dataDirs: [config.dataDir, ...(config.accounts ?? []).map((account) => account.dataDir), join(homedir(), ".proton-mail-bridge-client")].filter(Boolean),
    claudeConfigFiles: claude ? [claude] : [],
  };
}

/** The folder in effect and where it comes from. The environment wins; a remembered folder is checked again each time. */
export async function readDownloadFolder(config: DownloadFolderConfig): Promise<DownloadFolderState> {
  const env = fromEnvironment(config.runtime);
  if (env) return { source: "environment", path: env };
  let path: unknown;
  try {
    path = (JSON.parse(await readFile(join(config.dataDir, DOWNLOAD_FOLDER_FILE), "utf8")) as { path?: unknown }).path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { source: "none" };
    return { source: "none", ignored: `${DOWNLOAD_FOLDER_FILE} in the data directory could not be read.` };
  }
  if (typeof path !== "string" || !path) return { source: "none", ignored: `${DOWNLOAD_FOLDER_FILE} holds no folder.` };
  const problem = attachFolderProblem(path, policy(config));
  if (problem) return { source: "none", ignored: `${path} ${problem}` };
  const info = await stat(path).catch(() => undefined);
  if (info && !info.isDirectory()) return { source: "none", ignored: `${path} is not a folder.` };
  return { source: "remembered", path };
}

/** For doctor: the folder in effect and where it comes from. */
export async function describeDownloadFolder(config: DownloadFolderConfig): Promise<DownloadFolderState & { note?: string }> {
  const state = await readDownloadFolder(config);
  return state.source === "none" ? { ...state, note: `The first save asks the user for a folder; ${SETTING} sets one without asking.` } : state;
}

/** The folder offered to the person: inside a Proton Drive sync folder when there is one, else a folder in Downloads. Creates nothing. */
export function proposeDownloadFolder(config: DownloadFolderConfig, platform: NodeJS.Platform = process.platform): { path: string; inDrive: boolean } {
  const home = homedir();
  const cloud = join(home, "Library", "CloudStorage");
  // The macOS sync folder of the Drive app comes before a folder that only carries its name.
  const roots = protonDriveRoots({ home, platform }).sort((left, right) => Number(isPathInside(cloud, right, sep)) - Number(isPathInside(cloud, left, sep)));
  for (const root of roots) {
    const path = resolve(join(root, config.runtime.driveFolder ?? DEFAULT_DRIVE_FOLDER));
    if (!attachFolderProblem(path, policy(config))) return { path, inDrive: true };
  }
  return { path: join(home, "Downloads", "Proton Mail"), inDrive: false };
}

/** What the person is told when they could not be asked, or said no. */
export function downloadFolderInstructions(config: DownloadFolderConfig, why: string): string {
  const proposal = proposeDownloadFolder(config);
  return `No download folder is set, so nothing was saved. ${why} Proposed folder: ${proposal.path}`
    + `${proposal.inDrive ? " (files saved there are uploaded to Proton Drive)" : ""}. `
    + `To use it or another folder, the user sets ${SETTING} to the full path in this server's environment in the MCP client configuration `
    + `(Claude Desktop bundle: the extension's "Attachment download directory" setting) and restarts the client, or runs a save command such as `
    + "`proton-mail-bridge-client save-attachment <emailId> <attachmentId>` in a terminal and answers the question there. "
    + attachFolderHelp(config.runtime.driveFolder, SETTING);
}

export interface EnsureDownloadFolderOptions {
  config: DownloadFolderConfig;
  /** Runtime settings of the other account services, which may be copies of config.runtime. */
  runtimes?: ProtonRuntimeConfig[];
  server: ElicitingServer;
}

// Per data directory: the question now open (parallel saves ask once), and a "no" that holds until the server restarts.
const asking = new Map<string, Promise<string>>();
const declined = new Set<string>();

function refusal(config: DownloadFolderConfig, why: string): McpError {
  return new McpError(ErrorCode.InvalidParams, downloadFolderInstructions(config, why));
}

async function ask(config: DownloadFolderConfig, server: ElicitingServer, ignored: string | undefined): Promise<string> {
  const proposal = proposeDownloadFolder(config);
  const seconds = config.runtime.approvalTimeoutSeconds ?? DEFAULT_APPROVAL_TIMEOUT_SECONDS;
  let problem = ignored ? `The folder chosen before is no longer usable: ${ignored}` : undefined;
  for (let attempt = 0; attempt < MAX_ASKS; attempt += 1) {
    const message = [
      ...(problem ? [problem] : []),
      "No download folder is set. Where should files saved from your mail (attachments, exports) go?",
      `Proposed folder: ${proposal.path}`,
      ...(proposal.inDrive ? ["This folder is in Proton Drive: files saved there are uploaded to Proton Drive."] : []),
      `Choose "${USE_PROPOSAL}", or "${OTHER_PATH}" and give the full path, or cancel. The answer is remembered; ${SETTING} overrides it.`,
    ].join("\n");
    let answer;
    try {
      answer = await server.elicitInput(
        {
          message,
          // No default and a required choice: a client that accepts on its own, without the person choosing, sets nothing.
          requestedSchema: {
            type: "object",
            properties: {
              choice: { type: "string", title: "Choice", enum: [USE_PROPOSAL, OTHER_PATH] },
              folder: { type: "string", title: "Folder", description: `The full path, only for "${OTHER_PATH}".` },
            },
            required: ["choice"],
          },
        },
        { timeout: seconds * 1000 },
      );
    } catch {
      throw refusal(config, "The user could not be asked, or did not answer in time.");
    }
    if (answer.action !== "accept") {
      declined.add(config.dataDir);
      throw refusal(config, "The user did not choose a folder.");
    }
    const choice = answer.content?.choice;
    if (choice !== USE_PROPOSAL && choice !== OTHER_PATH) throw refusal(config, "The answer did not say which folder to use.");
    const typed = typeof answer.content?.folder === "string" ? answer.content.folder.trim() : "";
    try {
      if (choice === OTHER_PATH && !typed) throw new Error(`"${OTHER_PATH}" was chosen without a path.`);
      if (choice === USE_PROPOSAL && typed && typed !== proposal.path) throw new Error(`A path was typed, but "${USE_PROPOSAL}" was chosen.`);
      if (/[\p{Cc}\p{Cf}]/u.test(typed)) throw new Error("The folder contains a control character.");
      const { path } = await validateAttachmentsFolder(choice === OTHER_PATH ? expandHome(typed, homedir()) : proposal.path, policy(config));
      await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(join(config.dataDir, DOWNLOAD_FOLDER_FILE), `${JSON.stringify({ path, chosenAt: new Date().toISOString() }, null, 2)}\n`);
      return path;
    } catch (error) {
      problem = `That folder cannot be used: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  throw refusal(config, problem ?? "No usable folder was given.");
}

/**
 * Before a save: puts the folder in effect into the runtime settings, asking the person when there is none. Throws, with the
 * proposal and what to set, when there is none and they cannot or will not choose.
 */
export async function ensureDownloadFolder({ config, runtimes = [], server }: EnsureDownloadFolderOptions): Promise<void> {
  const state = await readDownloadFolder(config);
  if (state.source === "environment") return;
  const targets = new Set([config.runtime, ...runtimes]);
  let path = state.path;
  if (!path) {
    for (const runtime of targets) {
      if (runtime.rememberedDownloadDir) {
        delete runtime.allowFileDownloadDir;
        delete runtime.rememberedDownloadDir;
      }
    }
    if (!clientCanElicit(server)) throw refusal(config, "This client cannot ask the user (no MCP elicitation).");
    if (declined.has(config.dataDir)) throw refusal(config, "The user was asked already and did not choose one; restart the server to be asked again.");
    let open = asking.get(config.dataDir);
    if (!open) {
      open = ask(config, server, state.ignored).finally(() => asking.delete(config.dataDir));
      asking.set(config.dataDir, open);
    }
    path = await open;
  }
  for (const runtime of targets) {
    runtime.allowFileDownloadDir = path;
    runtime.rememberedDownloadDir = path;
  }
}
