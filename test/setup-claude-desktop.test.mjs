import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  buildWizardEnv,
  NEW_INSTALL_ENV,
  normalizePortInput,
  parseYesNoAnswer,
} from "../dist/scripts/setup-claude-desktop.js";

test("parseYesNoAnswer supports blank values and common yes or no inputs", () => {
  assert.equal(parseYesNoAnswer("", true), true);
  assert.equal(parseYesNoAnswer("y", false), true);
  assert.equal(parseYesNoAnswer("No", true), false);
});

test("normalizePortInput keeps the fallback for blank values", () => {
  assert.equal(normalizePortInput("", 1143), 1143);
  assert.equal(normalizePortInput("1025", 1143), 1025);
});

test("buildWizardEnv fills the standard Proton Bridge defaults", () => {
  const env = buildWizardEnv({
    username: "user@proton.me",
    password: "bridge-pass",
  });

  assert.equal(env.PROTONMAIL_USERNAME, "user@proton.me");
  assert.equal(env.PROTONMAIL_PASSWORD, "bridge-pass");
  assert.equal(env.PROTONMAIL_IMAP_HOST, "127.0.0.1");
  assert.equal(env.PROTONMAIL_IMAP_PORT, "1143");
  assert.equal(env.PROTONMAIL_SMTP_HOST, "127.0.0.1");
  assert.equal(env.PROTONMAIL_SMTP_PORT, "1025");
  assert.equal(env.PROTONMAIL_AUTO_SYNC, "true");
  assert.equal(NEW_INSTALL_ENV.PROTONMAIL_ALLOW_SEND, "true");
  assert.match(NEW_INSTALL_ENV.PROTONMAIL_ALLOWED_ACTIONS, /archive/);
});

test("buildWizardEnv carries a certificate pin set in the shell into the client config", () => {
  const answers = { username: "u@example.com", password: "p" };
  assert.equal(buildWizardEnv(answers, { PROTONMAIL_TLS_CA_FILE: " /certs/bridge.pem " }).PROTONMAIL_TLS_CA_FILE, resolve("/certs/bridge.pem"));
  for (const env of [{}, { PROTONMAIL_TLS_CA_FILE: "  " }]) {
    assert.equal("PROTONMAIL_TLS_CA_FILE" in buildWizardEnv(answers, env), false);
  }
});
