import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { TOOLS } from "../dist/tools/definitions.js";
import { assertAttachmentBudget, driveRecipe, driveRemoteFolder } from "../dist/utils/attachment-files.js";
import { parseDriveLinks } from "../dist/utils/drive-links.js";

test("the over-limit prose and the handoff plan send the link through driveLinks", () => {
  assert.match(driveRecipe(), /driveLinks/);
  assert.doesNotMatch(driveRecipe(), /in the (message )?body/);
  assert.throws(() => assertAttachmentBudget([{ name: "a.bin", bytes: 2 }], 1), (error) => {
    const step = error.data.driveHandoff.steps.find((entry) => entry.action === "draft_link");
    return /driveLinks/.test(step.instruction) && /driveLinks/.test(error.message);
  });
  const descriptions = JSON.stringify(TOOLS);
  assert.doesNotMatch(descriptions, /put the link in the body/);
  const send = TOOLS.find((tool) => tool.name === "send_email");
  assert.match(send.description, /driveLinks/);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /puts the link in the message body/);
});

// The contract with proton-drive-mcp 1.14.2: absolute paths under /my-files, folders made one level at a time before the upload.
test("the handoff plan matches the Drive tools' arguments", () => {
  for (const [folder, remote] of [["Mail", "/my-files/Mail"], ["/Mail/Out/", "/my-files/Mail/Out"], ["my-files/Mail", "/my-files/Mail"], ["/", "/my-files"]]) {
    assert.equal(driveRemoteFolder(folder), remote);
  }
  assert.throws(() => assertAttachmentBudget([{ name: "a.bin", bytes: 2 }], 1, "Mail"), (error) => {
    const { destinationFolder, steps } = error.data.driveHandoff;
    assert.match(destinationFolder, /^\/my-files\/Mail\/\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/);
    const at = (action) => steps.findIndex((step) => step.action === action);
    assert.ok(at("create_folder") < at("upload") && at("upload") < at("create_link") && at("create_link") < at("read_link") && at("read_link") < at("draft_link"));
    assert.match(steps[at("upload")].instruction, /localPath.*remotePath.*fileConflictStrategy/);
    assert.match(steps[at("read_link")].instruction, /shareUrl .*shareUrlExpiresAt as expiresAt, sharePasswordProtected as passwordProtected/);
    return true;
  });
});

test("a link as drive_share_status reports it is accepted by driveLinks", () => {
  const status = { shareUrl: "https://drive.proton.me/urls/ABC123XYZ0#s3cretKey9abc", shareUrlExpiresAt: "2027-03-01T00:00:00.000Z", sharePasswordProtected: true };
  const [link] = parseDriveLinks([{ url: status.shareUrl, expiresAt: status.shareUrlExpiresAt, passwordProtected: status.sharePasswordProtected }], Date.parse("2026-12-30T00:00:00Z"));
  assert.equal(link.url, status.shareUrl);
  assert.equal(link.expiresAt, status.shareUrlExpiresAt);
});
