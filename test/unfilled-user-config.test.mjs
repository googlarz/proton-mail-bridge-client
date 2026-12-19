import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildConfigFromEnv } from "../dist/index.js";
import { applySignature } from "../dist/services/smtp-service.js";
import { optionalEnv, optionalPathEnv } from "../dist/utils/env.js";

// Claude Desktop passes an optional bundle setting the user left blank as its literal template
// ("${user_config.embeddings_url}"), and the bundle's data_dir default as an unexpanded "${HOME}/...".
// The server must start with exactly the environment the bundle produces when only the login is filled in.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "mcpb", "manifest.json"), "utf8"));
const bundleEnv = manifest.server.mcp_config.env;

function withBundleEnv(filled, fn) {
  const keys = Object.keys(bundleEnv);
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const [key, template] of Object.entries(bundleEnv)) {
    const setting = /^\$\{user_config\.([^}]+)\}$/.exec(template)?.[1];
    process.env[key] = setting && Object.hasOwn(filled, setting) ? String(filled[setting]) : template;
  }
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

const login = { protonmail_username: "owner@example.com", protonmail_password: "x" };

test("the server starts when every optional bundle setting is left blank", () => {
  withBundleEnv(login, () => {
    const config = buildConfigFromEnv();
    const runtime = config.runtime;
    assert.equal(config.dataDir, join(homedir(), ".proton-mail-bridge-client"));
    assert.equal(runtime.embeddings, undefined);
    assert.equal(runtime.allowFileDownloadDir, undefined);
    assert.equal(runtime.allowAttachDir, undefined);
    assert.equal(runtime.ocrCommand, undefined);
    assert.equal(runtime.pdfBrowser, undefined);
    assert.equal(config.accounts.length, 1);
  });
});

test("the data directory default \"${HOME}/...\" is expanded when the host passes it unexpanded", () => {
  withBundleEnv({ ...login, data_dir: "${HOME}/.proton-mail-bridge-client" }, () => {
    assert.equal(buildConfigFromEnv().dataDir, join(homedir(), ".proton-mail-bridge-client"));
  });
});

test("an unfilled signature is not appended to sent mail", () => {
  withBundleEnv(login, () => {
    assert.deepEqual(applySignature("Hello", undefined), { body: "Hello", htmlBody: undefined });
  });
});

// Claude Desktop stores a setting's manifest default when the user leaves it alone (ports, hosts, switches).
const defaults = Object.fromEntries(
  Object.entries(manifest.user_config).filter(([, spec]) => spec.default !== undefined).map(([key, spec]) => [key, spec.default]),
);

test("the server starts with the defaults Claude Desktop stores and the other settings blank", () => {
  withBundleEnv({ ...defaults, ...login }, () => {
    const config = buildConfigFromEnv();
    assert.equal(config.dataDir, join(homedir(), ".proton-mail-bridge-client"));
    assert.equal(config.imap.port, 1143);
    assert.equal(config.smtp.port, 1025);
    assert.equal(config.runtime.embeddings, undefined);
  });
});

test("settings that are filled in still take effect", () => {
  withBundleEnv({ ...login, signature: "Zed", embeddings_url: "http://127.0.0.1:11434/api/embed", ocr_command: "tesseract" }, () => {
    const runtime = buildConfigFromEnv().runtime;
    assert.equal(runtime.embeddings?.api, "ollama");
    assert.equal(runtime.ocrCommand, "tesseract");
    assert.equal(applySignature("Hello", undefined).body, "Hello\n\nZed");
  });
});

test("optionalEnv and optionalPathEnv", () => {
  const key = "PROTONMAIL_TEST_OPTIONAL_ENV";
  const saved = process.env[key];
  try {
    for (const [value, expected] of [["", undefined], ["  ", undefined], ["${user_config.x}", undefined], [" a ", "a"]]) {
      process.env[key] = value;
      assert.equal(optionalEnv(key), expected, JSON.stringify(value));
    }
    process.env[key] = "${HOME}";
    assert.equal(optionalPathEnv(key), homedir());
    process.env[key] = "${HOME}/x";
    assert.equal(optionalPathEnv(key), join(homedir(), "x"));
    process.env[key] = "${HOMEDIR}/x";
    assert.equal(optionalPathEnv(key), undefined);
    process.env[key] = "/abs/path";
    assert.equal(optionalPathEnv(key), "/abs/path");
    delete process.env[key];
    assert.equal(optionalEnv(key), undefined);
  } finally {
    if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
  }
});
