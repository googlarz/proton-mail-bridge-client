import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMTPService } from "../dist/services/smtp-service.js";
import { SimpleIMAPService } from "../dist/services/simple-imap-service.js";
import { makeCertificate, startFakeBridge } from "./helpers/fake-bridge.mjs";
import { startFakeSmtp } from "./helpers/fake-smtp.mjs";

// Every connection mode against every certificate pin setting, on loopback, over real sockets. The question for each
// row is the one that matters if another program listens on Bridge's port: did the password reach it?

const served = makeCertificate();
const other = makeCertificate();
const skip = served && other ? false : "openssl not available";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// server: what listens. client: the SECURE setting ("auto" is SMTP with PROTONMAIL_SMTP_SECURE unset).
const servers = [
  { server: "implicit", client: "implicit", encrypted: true },
  { server: "starttls", client: "starttls", encrypted: true },
  { server: "plain", client: "starttls", encrypted: false },
];
const fallback = [
  { server: "starttls", client: "auto", encrypted: true },
  { server: "plain", client: "auto", encrypted: false },
];
const pins = [
  { pin: "none", trusted: true },
  { pin: "matching", certificate: served, trusted: true },
  { pin: "wrong", certificate: other, trusted: false },
];

async function withRuntime(certificate, run) {
  const dir = mkdtempSync(join(tmpdir(), "tls-wire-"));
  try {
    let tlsCaFile;
    if (certificate) {
      tlsCaFile = join(dir, "pin.pem");
      writeFileSync(tlsCaFile, certificate.cert);
    }
    await run({ tlsCaFile, idleMaxSeconds: 30 }, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const login = { host: "127.0.0.1", username: "owner@example.com", password: "secret" };

for (const { server, client, encrypted } of servers) {
  for (const { pin, certificate, trusted } of pins) {
    const delivered = encrypted && trusted;
    test(`IMAP ${server} server, ${pin} pin: password ${delivered ? "sent" : "never sent"}`, { skip }, async () => {
      const bridge = await startFakeBridge({ mode: server, certificate: served, folders: { INBOX: { messages: [] } } });
      await withRuntime(certificate, async (runtime, dataDir) => {
        const imap = new SimpleIMAPService({ imap: { ...login, port: bridge.port, secure: client === "implicit" }, smtp: {}, dataDir, runtime }, quiet);
        try {
          if (delivered) await imap.connect();
          else await assert.rejects(imap.connect(), encrypted ? /certificate/i : /STARTTLS/i);
          assert.equal(bridge.state.commands.some((command) => /^(LOGIN|AUTHENTICATE)\b/.test(command)), delivered);
          assert.equal(bridge.state.logins, delivered ? 1 : 0);
        } finally {
          await imap.disconnect();
          await bridge.close();
        }
      });
    });
  }
}

for (const { server, client, encrypted } of [...servers, ...fallback]) {
  for (const { pin, certificate, trusted } of pins) {
    const delivered = encrypted && trusted;
    test(`SMTP ${server} server, ${client} client, ${pin} pin: password ${delivered ? "sent" : "never sent"}`, { skip }, async () => {
      const fake = await startFakeSmtp({
        ...(server === "implicit" ? { tlsCredentials: served } : {}),
        ...(server === "starttls" ? { startTlsCredentials: served } : {}),
        ...(server === "plain" ? { startTls: false, plainAuth: true } : {}),
      });
      await withRuntime(certificate, async (runtime, dataDir) => {
        const secure = client !== "starttls";
        const smtp = new SMTPService({ smtp: { ...login, port: fake.port, secure, secureExplicit: client !== "auto" }, imap: {}, dataDir, runtime });
        try {
          if (delivered) await smtp.verifyConnection();
          else await assert.rejects(smtp.verifyConnection(), encrypted ? /certificate/i : /STARTTLS/i);
          assert.equal(fake.authAttempts.length > 0, delivered);
          if (client === "auto") assert.equal(smtp.effectiveSecure, false, "the fallback to STARTTLS happened");
        } finally {
          await smtp.close();
          fake.dropConnections();
          fake.server.close();
        }
      });
    });
  }
}
