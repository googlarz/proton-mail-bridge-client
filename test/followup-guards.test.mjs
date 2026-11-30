import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isGatedAction, isTrashPath } from "../dist/utils/mail-security.js";
import { needsApproval } from "../dist/utils/approval.js";
import { buildConfigFromEnv } from "../dist/config-env.js";
import { buildWizardEnv } from "../dist/scripts/setup-claude-desktop.js";

const declared = new Set(["confirmed", "dryRun", "targetFolder", "destination", "action"]);

test("moving to Trash is gated like trashing, moving elsewhere is not", () => {
  const calls = (folder) => [
    ["move_email", { targetFolder: folder }], ["bulk_move", { targetFolder: folder }], ["restore_email", { targetFolder: folder }],
    ["move_thread", { destination: folder }], ["batch_email_action", { action: "move", targetFolder: folder }],
    ["apply_thread_action", { action: " move ", targetFolder: folder }],
  ];
  for (const [name, args] of calls(" trash ")) {
    assert.equal(isGatedAction(name, args, declared), true, name);
    assert.equal(needsApproval(name, args, declared), true, name);
    assert.equal(isGatedAction(name, { ...args, dryRun: true }, declared), false, `${name} preview`);
  }
  for (const spelling of ["Trash/", "/Trash", "//trash//", "/ Trash", "INBOX.Trash", "inbox.trash/"]) {
    for (const [name, args] of calls(spelling)) assert.equal(isGatedAction(name, args, declared), true, `${name} ${spelling}`);
    // A plan is refused for it too.
    assert.equal(isTrashPath(spelling), true, spelling);
  }
  for (const folder of ["Archive", "Folders/Trash", undefined]) {
    for (const [name, args] of calls(folder)) assert.equal(isGatedAction(name, args, declared), false, `${name} ${folder}`);
  }
});

test("an unreadable certificate pin stops startup, and the wizard writes an absolute path", () => {
  const before = { ...process.env };
  Object.assign(process.env, { PROTONMAIL_USERNAME: "me@example.com", PROTONMAIL_PASSWORD: "x", PROTONMAIL_TLS_CA_FILE: "/nonexistent/bridge.pem" });
  try {
    assert.throws(() => buildConfigFromEnv(), /PROTONMAIL_TLS_CA_FILE cannot be read \(ENOENT\)/);
  } finally {
    process.env = before;
  }
  const env = buildWizardEnv({ username: "me@example.com", password: "x" }, { PROTONMAIL_TLS_CA_FILE: "certs/bridge.pem" });
  assert.equal(env.PROTONMAIL_TLS_CA_FILE, resolve("certs/bridge.pem"));
});
