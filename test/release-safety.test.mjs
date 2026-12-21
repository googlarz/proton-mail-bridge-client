import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const home = mkdtempSync(join(tmpdir(), "registry test "));
const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "" };
test.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

test("M3 the registry npm command initializes MCP over stdio", async () => {
  const entry = JSON.parse(read("server.json")).packages[0];
  const pkg = JSON.parse(read("package.json"));
  const args = [pkg.bin[entry.identifier], ...(entry.packageArguments ?? []).map((arg) => arg.value)];
  const transport = new StdioClientTransport({ command: process.execPath, args, env, stderr: "pipe" });
  const client = new Client({ name: "registry-test", version: "1" });
  try {
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.length);
  } finally {
    await client.close();
  }
});

test("M10 only the isolated tarball publish job can mint an OIDC token", () => {
  const [build, publish] = read(".github/workflows/publish.yml").split("\n  publish:");
  assert.doesNotMatch(build, /id-token: write/);
  assert.match(build, /npm test[\s\S]*npm pack[\s\S]*upload-artifact@/);
  assert.match(publish, /needs: build/);
  assert.match(publish, /id-token: write/);
  assert.match(publish, /download-artifact@[\s\S]*npm publish .*\.tgz --ignore-scripts/);
  assert.doesNotMatch(publish, /checkout@|npm (ci|install|test|run)/);
  assert.match(publish, /node-version: '\d+\.\d+\.\d+'/);
});

test("L1 Homebrew executable prints the formula without --write", () => {
  const preload = "globalThis.fetch = async () => new Response('fixture')";
  const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), "scripts/homebrew-formula.mjs", "2.3.2"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proton-mail-bridge-client-2\.3\.2\.tgz/);
});

test("L2 packaging passes paths with spaces to npm and npx without a shell", async () => {
  for (const script of ["build-mcpb", "pack-smoke"]) {
    const source = read("scripts/" + script + ".mjs");
    assert.doesNotMatch(source, /shell:|npm\.cmd/);
    assert.match(source, /npmCommand/);
  }
  const { npmCommand } = await import("../scripts/npm-command.mjs");
  const saved = process.env.npm_execpath;
  try {
    process.env.npm_execpath = join(home, "npm-cli.js");
    for (const name of ["npm", "npx"]) {
      writeFileSync(join(home, name + "-cli.js"), "console.log(JSON.stringify(process.argv.slice(2)))");
      const args = ["pack", join(home, "output file.mcpb")];
      const result = spawnSync(...npmCommand(name, args), { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), args);
    }
  } finally {
    if (saved === undefined) delete process.env.npm_execpath; else process.env.npm_execpath = saved;
  }
  assert.match(read(".github/workflows/ci.yml"), /working-directory: package test[\s\S]*run: npm run smoke:pack/);
});
