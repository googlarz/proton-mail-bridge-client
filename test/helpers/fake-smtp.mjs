import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A small in-process SMTP server for tests that need real bytes on a real socket.

// Like Bridge, it takes a password only over TLS: AUTH is advertised after the upgrade (or on implicit TLS) and
// refused with 530 before it. plainAuth is the impostor case: no TLS, and a server happy to read the password.
export function startFakeSmtp({ rejectRcpt = [], tlsCredentials, startTls = true, startTlsCredentials, plainAuth = false } = {}) {
  const received = [];
  const commands = [];
  const sockets = new Set();
  // Every AUTH line and credential reply that reached the server, encrypted or not.
  const authAttempts = [];
  // Without implicit TLS the server offers STARTTLS, as Bridge does.
  const upgradeCredentials = !tlsCredentials && startTls ? startTlsCredentials ?? selfSignedCredentials() : undefined;
  const onConnection = (socket, upgraded = false) => {
    let buffer = "";
    let mode = "command"; // command | data | authUser | authPass | authPlain
    let session = { rcpt: [], from: undefined, auth: undefined, data: "" };
    const authAllowed = upgraded || Boolean(tlsCredentials) || plainAuth;
    const say = (line) => socket.write(`${line}\r\n`);
    socket.on("error", () => {});
    if (!upgraded) say("220 fake.example ESMTP");
    const onData = (chunk) => {
      buffer += chunk.toString("latin1");
      for (;;) {
        if (mode === "data") {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          session.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          received.push({ ...session });
          session = { rcpt: [], from: undefined, auth: session.auth, data: "" };
          mode = "command";
          say("250 2.0.0 Ok: queued as FAKE123");
          continue;
        }
        const eol = buffer.indexOf("\r\n");
        if (eol === -1) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        if (mode !== "command") authAttempts.push(line);
        if (mode === "authUser") { session.auth = { user: Buffer.from(line, "base64").toString() }; mode = "authPass"; say("334 UGFzc3dvcmQ6"); continue; }
        if (mode === "authPass") { session.auth.pass = Buffer.from(line, "base64").toString(); mode = "command"; say("235 2.7.0 Authentication successful"); continue; }
        if (mode === "authPlain") { const [, user, pass] = Buffer.from(line, "base64").toString().split("\0"); session.auth = { user, pass }; mode = "command"; say("235 2.7.0 Authentication successful"); continue; }
        const [verb, ...rest] = line.split(" ");
        commands.push(verb.toUpperCase());
        const arg = rest.join(" ");
        switch (verb.toUpperCase()) {
          case "EHLO": say("250-fake.example"); if (upgradeCredentials && !upgraded) say("250-STARTTLS"); if (authAllowed) say("250-AUTH PLAIN LOGIN"); say("250 8BITMIME"); break;
          case "STARTTLS":
            if (!upgradeCredentials) { say("502 5.5.2 Command not recognized"); break; }
            say("220 2.0.0 Ready to start TLS");
            socket.removeListener("data", onData);
            onConnection(new tls.TLSSocket(socket, { isServer: true, ...upgradeCredentials }), true);
            return;
          case "HELO": say("250 fake.example"); break;
          case "AUTH":
            authAttempts.push(line);
            if (!authAllowed) { say("530 5.7.0 Must issue a STARTTLS command first"); break; }
            if (/^PLAIN/i.test(arg)) { const inline = arg.split(" ")[1]; if (inline) { const [, user, pass] = Buffer.from(inline, "base64").toString().split("\0"); session.auth = { user, pass }; say("235 2.7.0 Authentication successful"); } else { mode = "authPlain"; say("334 "); } }
            else { mode = "authUser"; say("334 VXNlcm5hbWU6"); }
            break;
          case "MAIL": session.from = /<([^>]*)>/.exec(arg)?.[1]; say("250 2.1.0 Ok"); break;
          case "RCPT": {
            const address = /<([^>]*)>/.exec(arg)?.[1];
            if (rejectRcpt.includes(address)) { say("550 5.1.1 User unknown"); } else { session.rcpt.push(address); say("250 2.1.5 Ok"); }
            break;
          }
          case "DATA": mode = "data"; say("354 End data with <CR><LF>.<CR><LF>"); break;
          case "RSET": session.rcpt = []; say("250 2.0.0 Ok"); break;
          case "NOOP": say("250 2.0.0 Ok"); break;
          case "QUIT": say("221 2.0.0 Bye"); socket.end(); break;
          default: say("502 5.5.2 Command not recognized");
        }
      }
    };
    socket.on("data", onData);
  };
  const accept = (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    onConnection(socket);
  };
  const server = tlsCredentials ? tls.createServer(tlsCredentials, accept) : net.createServer(accept);
  const dropConnections = () => { for (const socket of sockets) socket.destroy(); };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, received, commands, authAttempts, dropConnections, port: server.address().port })));
}

// A throwaway self-signed certificate, made at test time (nothing secret is committed).
export function selfSignedCredentials() {
  const dir = mkdtempSync(join(tmpdir(), "smtp-test-cert-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) };
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
