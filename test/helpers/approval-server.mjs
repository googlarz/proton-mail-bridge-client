// A server over the fake Bridge and the fake SMTP, with a client that answers the approval questions and records them.

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../dist/index.js";
import { createEmailId, slugifyAccountAddress } from "../../dist/utils/helpers.js";
import { closeTrackedIndexes } from "./close-indexes.mjs";
import { createMessage, makeCertificate, startFakeBridge } from "./fake-bridge.mjs";
import { startFakeSmtp } from "./fake-smtp.mjs";

export const ME = "owner@example.com";
export const certificate = makeCertificate();
export const skip = certificate ? false : "openssl is not available to make a test certificate";
export const emailId = (uid, folder = "INBOX", uidValidity = "100") => createEmailId(folder, uid, uidValidity);
export const line = (question, label) => question.split("\n").find((entry) => entry.startsWith(`${label}: `));
export { createMessage };

export function standardFolders(messages = [1, 2, 3, 4, 5].map((uid) => createMessage(uid, { subject: `Subject ${uid}`, from: `p${uid}@example.org` }))) {
  return {
    INBOX: { uidValidity: 100, messages },
    Sent: { uidValidity: 1, specialUse: "\\Sent", messages: [] },
    Trash: { uidValidity: 1, specialUse: "\\Trash", messages: [] },
    Drafts: { uidValidity: 1, specialUse: "\\Drafts", messages: [] },
    Archive: { uidValidity: 1, specialUse: "\\Archive", messages: [] },
    "Folders/Work": { uidValidity: 7, messages: [] },
  };
}

export async function withApprovalServer(fn, { runtime = {}, folders = standardFolders(), addresses = [ME], answer = "accept" } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "approval-server-")));
  const bridge = await startFakeBridge({ mode: "starttls", certificate, accounts: Object.fromEntries(addresses.map((address) => [address, "secret"])), folders });
  const smtp = await startFakeSmtp();
  const accounts = addresses.map((address, index) => ({
    address, slug: slugifyAccountAddress(address),
    imap: { host: "127.0.0.1", port: bridge.port, secure: false, username: address, password: "secret" },
    smtp: { host: "127.0.0.1", port: smtp.port, secure: false, username: address, password: "secret" },
    dataDir: index ? join(dir, `account-${index}`) : dir,
  }));
  const config = {
    smtp: accounts[0].smtp, imap: accounts[0].imap, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5, accounts,
    runtime: { readOnly: false, allowSend: true, allowRemoteDraftSync: true, allowedActions: ["mark_read", "mark_unread", "star", "unstar", "archive", "trash", "restore", "move", "delete"],
      startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false, autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30,
      confirmDestructive: true, allowEmptyFolder: true, restrictOutboundToSelf: false, maxInlineBytes: 40960, opDelayMs: 0, approval: "require", ...runtime },
  };
  const { server, accountManager } = createServer(config, { startBackgroundSync: false });
  const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
  const asked = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params.message); return { action: answer }; });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const text = (result) => result.content[0].text;
  // uid and flags of every message in a folder of the fake Bridge.
  const box = (folder) => bridge.folders[folder]?.messages.map((message) => `${message.uid}[${[...message.flags]}]`);
  try {
    await fn({ call, text, asked, box, bridge, smtp, dir, accountManager, client });
  } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await bridge.close();
    smtp.dropConnections();
    smtp.server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
