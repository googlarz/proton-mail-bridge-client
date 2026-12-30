import test from "node:test";
import assert from "node:assert/strict";
import { handleAttachmentTool } from "../dist/tools/attachments.js";

test("saving an attachment leaves an audit record", async () => {
  const entries = [];
  const bundle = {
    auditService: { record: async (entry) => entries.push(entry) },
    imapService: { saveAttachment: async () => ({ emailId: "INBOX::1::1", saved: true, attachment: { id: "a1", filename: "a.txt" } }) },
  };
  const ctx = {
    config: { runtime: { allowFileDownloadDir: "/tmp/downloads" } },
    accountManager: { primary: () => bundle },
    primaryBundle: bundle,
    resolveAccountForEmailId: (id) => ({ bundle, rest: id }),
    prefixedIdFor: (_, id) => id,
  };
  await handleAttachmentTool("save_attachment", { emailId: "INBOX::1::1", attachmentId: "a1" }, ctx);
  assert.deepEqual(entries.map((entry) => [entry.tool, entry.status]), [["save_attachment", "success"]]);
});
