import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tlsOptionsFor } from "../dist/utils/tls.js";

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
