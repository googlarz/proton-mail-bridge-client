import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tlsModeFor, tlsOptionsFor } from "../dist/utils/tls.js";

test("a pinned certificate is verified on loopback too; without one loopback stays unverified", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tls-pin-"));
  const tlsCaFile = join(dir, "bridge.pem");
  await writeFile(tlsCaFile, "PEM");
  try {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      const pinned = tlsOptionsFor(host, { tlsCaFile });
      assert.equal(String(pinned.ca), "PEM");
      assert.notEqual(pinned.rejectUnauthorized, false);
      assert.deepEqual(tlsOptionsFor(host, {}), { rejectUnauthorized: false });
    }
    // A host named in PROTONMAIL_TLS_INSECURE_HOSTS stays unverified: the user asked for that.
    assert.deepEqual(tlsOptionsFor("127.0.0.1", { tlsCaFile, tlsInsecureHosts: ["127.0.0.1"] }), { rejectUnauthorized: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tlsModeFor names the check that tlsOptionsFor applies", () => {
  const tlsCaFile = "/nonexistent/bridge.pem";
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    assert.equal(tlsModeFor(host, {}), "unverified-loopback");
    assert.equal(tlsModeFor(host, { tlsCaFile }), "verified-pinned");
  }
  assert.equal(tlsModeFor("bridge.lan", {}), "system");
  assert.equal(tlsModeFor("bridge.lan", { tlsCaFile }), "verified-pinned");
  assert.equal(tlsModeFor(" Bridge.LAN ", { tlsCaFile, tlsInsecureHosts: ["bridge.lan"] }), "unverified-listed");
});

test("status, doctor and connection-status show the TLS mode of each connection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tls-mode-cli-"));
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (args) => spawnSync(process.execPath, [cli, ...args], {
    env: {
      ...process.env,
      PROTONMAIL_USERNAME: "user@example.com", PROTONMAIL_PASSWORD: "dummy", PROTONMAIL_DATA_DIR: dir,
      PROTONMAIL_IMAP_HOST: "127.0.0.1", PROTONMAIL_IMAP_PORT: "9", PROTONMAIL_SMTP_HOST: "localhost", PROTONMAIL_SMTP_PORT: "9",
      PROTONMAIL_TLS_CA_FILE: "", PROTONMAIL_TLS_INSECURE_HOSTS: "localhost",
    },
    encoding: "utf8",
    timeout: 60_000,
  }).stdout;
  try {
    const expected = ["unverified-loopback", "unverified-listed"];
    const status = JSON.parse(run(["status", "--json"]));
    assert.deepEqual([status.imapTlsMode, status.smtpTlsMode], expected);
    assert.match(run(["status"]), /IMAP: 127\.0\.0\.1:9 \(TLS: unverified-loopback\)\nSMTP: localhost:9 \(TLS: unverified-listed\)/);
    const doctor = JSON.parse(run(["doctor", "--json"]));
    assert.deepEqual([doctor.imapTlsMode, doctor.smtpTlsMode], expected);
    const connection = JSON.parse(run(["connection-status", "--json"]));
    assert.deepEqual([connection.imap.tlsMode, connection.smtp.tlsMode], expected);
    for (const tool of ["get-connection-status", "run-doctor"]) {
      const content = JSON.parse(run([tool, "--json"])).structuredContent;
      assert.deepEqual([content.imap.tlsMode, content.smtp.tlsMode], expected, tool);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
