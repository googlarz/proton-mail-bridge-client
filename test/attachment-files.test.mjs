import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES_CEILING, MAX_ATTACHMENT_FILES, assertAttachmentBudget, assertAttachmentsWithinLimit,
  collectAttachmentFiles, contentTypeForFile, hasAttachmentPaths, loadAttachmentFiles, parseAttachmentPaths,
} from "../dist/utils/attachment-files.js";
import { collectAttachments } from "../dist/tools/outgoing-attachments.js";
import { buildConfigFromEnv, parseAttachDirEnv, parseAttachmentLimitEnv } from "../dist/config-env.js";

// attachmentPaths: files are read only from PROTONMAIL_ALLOW_ATTACH_DIR, never through a link, only regular files, and the
// size limit is applied before anything is read.

const MB = 1024 * 1024;

async function withDirs(fn) {
  const root = await mkdtemp(join(tmpdir(), "attach-files-"));
  const allowed = join(root, "allowed");
  const dataDir = join(root, "data");
  await mkdir(allowed);
  await mkdir(dataDir);
  const config = (runtime = {}) => ({ dataDir, runtime: { allowAttachDir: allowed, ...runtime } });
  try {
    await fn({ root, allowed, dataDir, config });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// Links need privileges on Windows: those tests are skipped there when they cannot be made.
async function tryLink(target, path, type) {
  try {
    await symlink(target, path, type);
    return true;
  } catch {
    return false;
  }
}

const load = (config, specs, read = true) => loadAttachmentFiles(config, parseAttachmentPaths(specs), { read });

// ---------------------------------------------------------------- reading

test("a file inside the allowed folder is read as base64 with its name and a content type from the extension", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "report.pdf"), "pdf-bytes");
    const [file] = await load(config(), ["report.pdf"]);
    assert.equal(Buffer.from(file.content, "base64").toString(), "pdf-bytes");
    assert.equal(file.filename, "report.pdf");
    assert.equal(file.contentType, "application/pdf");
    assert.equal(file.size, 9);
    assert.match(file.path, /report\.pdf$/);
  });
});

test("a relative path is relative to the allowed folder, an absolute one inside it works, and a sub folder is fine", async () => {
  await withDirs(async ({ allowed, config }) => {
    await mkdir(join(allowed, "sub"));
    await writeFile(join(allowed, "sub", "a.txt"), "a");
    await writeFile(join(allowed, "b.txt"), "b");
    const files = await load(config(), ["sub/a.txt", join(allowed, "b.txt")]);
    assert.deepEqual(files.map((file) => file.filename), ["a.txt", "b.txt"]);
  });
});

test("the object form overrides the name and content type; an unknown extension is octet-stream", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "data.bin"), "x");
    const [plain] = await load(config(), ["data.bin"]);
    assert.equal(plain.contentType, "application/octet-stream");
    const [named] = await load(config(), [{ path: "data.bin", filename: "invoice 2026.pdf", contentType: "application/pdf" }]);
    assert.equal(named.filename, "invoice 2026.pdf");
    assert.equal(named.contentType, "application/pdf");
    assert.equal(contentTypeForFile("PHOTO.JPG"), "image/jpeg");
  });
});

test("an override name is made safe like any file name", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "a.txt"), "x");
    const [file] = await load(config(), [{ path: "a.txt", filename: "../../etc/passwd" }]);
    assert.ok(!/[\\/]/.test(file.filename), file.filename);
  });
});

test("the allowed folder given by a path through a link works (a symlinked temp or home folder)", async (t) => {
  await withDirs(async ({ root, allowed, dataDir }) => {
    const via = join(root, "via");
    if (!(await tryLink(allowed, via, "dir"))) return t.skip("symlinks need privileges here");
    await writeFile(join(allowed, "a.txt"), "x");
    const config = { dataDir, runtime: { allowAttachDir: via } };
    const [file] = await load(config, [join(via, "a.txt")]);
    assert.equal(file.filename, "a.txt");
    const [relative] = await load(config, ["a.txt"]);
    assert.equal(relative.filename, "a.txt");
  });
});

// ---------------------------------------------------------------- the folder setting

test("without PROTONMAIL_ALLOW_ATTACH_DIR the feature is refused and says which setting to use", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "a.txt"), "x");
    // The download folder is NOT a fallback: it was configured to write into, not to read from.
    const noDir = { ...config(), runtime: { allowFileDownloadDir: allowed } };
    await assert.rejects(load(noDir, ["a.txt"]), /PROTONMAIL_ALLOW_ATTACH_DIR/);
  });
});

test("an allowed folder that does not exist is a clear error", async () => {
  await withDirs(async ({ root, dataDir }) => {
    const config = { dataDir, runtime: { allowAttachDir: join(root, "missing") } };
    await assert.rejects(load(config, ["a.txt"]), /PROTONMAIL_ALLOW_ATTACH_DIR .* does not exist/);
  });
});

// ---------------------------------------------------------------- guards

test("a path that leaves the allowed folder is refused: traversal, absolute, and a sibling with the same prefix", async () => {
  await withDirs(async ({ root, allowed, config }) => {
    await writeFile(join(root, "secret.txt"), "secret");
    await mkdir(join(root, "allowed-evil"));
    await writeFile(join(root, "allowed-evil", "x.txt"), "x");
    for (const path of ["../secret.txt", "sub/../../secret.txt", join(root, "secret.txt"), join(root, "allowed-evil", "x.txt"), "/etc/hosts"]) {
      await assert.rejects(load(config(), [path]), /outside PROTONMAIL_ALLOW_ATTACH_DIR/, path);
    }
    await assert.rejects(load(config(), [allowed]), /allowed folder itself/);
  });
});

test("a missing file is refused, and a NUL byte never reaches the filesystem", async () => {
  await withDirs(async ({ config }) => {
    await assert.rejects(load(config(), ["nope.txt"]), /does not exist/);
    assert.throws(() => parseAttachmentPaths(["a.txt\0.pdf"]), /NUL/);
  });
});

test("a symbolic link to a file is refused, even one that points inside the allowed folder", async (t) => {
  await withDirs(async ({ root, allowed, config }) => {
    await writeFile(join(allowed, "real.txt"), "x");
    await writeFile(join(root, "outside.txt"), "outside");
    if (!(await tryLink(join(allowed, "real.txt"), join(allowed, "inside-link.txt"), "file"))) return t.skip("symlinks need privileges here");
    await tryLink(join(root, "outside.txt"), join(allowed, "outside-link.txt"), "file");
    await assert.rejects(load(config(), ["inside-link.txt"]), /symbolic link/);
    await assert.rejects(load(config(), ["outside-link.txt"]), /symbolic link/);
  });
});

test("a dangling symbolic link is refused, not reported as a missing file", async (t) => {
  await withDirs(async ({ root, allowed, config }) => {
    if (!(await tryLink(join(root, "gone.txt"), join(allowed, "dangling.txt"), "file"))) return t.skip("symlinks need privileges here");
    await assert.rejects(load(config(), ["dangling.txt"]), /symbolic link/);
  });
});

test("a file below a symlinked folder is refused, whether the folder points outside or inside", async (t) => {
  await withDirs(async ({ root, allowed, config }) => {
    await mkdir(join(root, "elsewhere"));
    await writeFile(join(root, "elsewhere", "secret.txt"), "secret");
    await mkdir(join(allowed, "real"));
    await writeFile(join(allowed, "real", "a.txt"), "a");
    if (!(await tryLink(join(root, "elsewhere"), join(allowed, "out-dir"), "dir"))) return t.skip("symlinks need privileges here");
    await tryLink(join(allowed, "real"), join(allowed, "in-dir"), "dir");
    await assert.rejects(load(config(), ["out-dir/secret.txt"]), /symbolic link/);
    await assert.rejects(load(config(), ["in-dir/a.txt"]), /symbolic link/);
  });
});

test("a folder cannot be attached", async () => {
  await withDirs(async ({ allowed, config }) => {
    await mkdir(join(allowed, "folder"));
    await assert.rejects(load(config(), ["folder"]), /not a regular file/);
    await assert.rejects(load(config(), ["folder/x.txt"]), /does not exist/);
  });
});

test("a named pipe is refused without opening it (a read would block the server forever)", async (t) => {
  if (process.platform === "win32") return t.skip("no named pipes here");
  await withDirs(async ({ allowed, config }) => {
    try {
      execFileSync("mkfifo", [join(allowed, "pipe")]);
    } catch {
      return t.skip("mkfifo is not available");
    }
    await assert.rejects(load(config(), ["pipe"]), /not a regular file/);
  });
});

test("a device file is refused (nothing can be attached from /dev, which is also outside the folder)", async (t) => {
  if (process.platform === "win32") return t.skip("no device files here");
  await withDirs(async ({ config }) => {
    await assert.rejects(load(config(), ["/dev/null"]), /outside PROTONMAIL_ALLOW_ATTACH_DIR/);
    const dev = { dataDir: "/nonexistent-data", runtime: { allowAttachDir: "/dev" } };
    await assert.rejects(load(dev, ["null"]), /not a regular file/);
    await assert.rejects(load(dev, ["zero"]), /not a regular file/);
  });
});

test("the server's own data directory is never attached, even when the allowed folder contains it", async () => {
  await withDirs(async ({ root, dataDir }) => {
    await writeFile(join(dataDir, "drafts.json"), "[]");
    await writeFile(join(root, "fine.txt"), "x");
    const config = { dataDir, runtime: { allowAttachDir: root } };
    await assert.rejects(load(config, ["data/drafts.json"]), /server's own data directory/);
    const [file] = await load(config, ["fine.txt"]);
    assert.equal(file.filename, "fine.txt");
  });
});

// ---------------------------------------------------------------- size policy

test("an enormous file is refused from its size alone, before anything is read", async () => {
  await withDirs(async ({ allowed, config }) => {
    // A sparse 3 GiB file: reading it into memory would be slow and large; a size check is instant.
    const handle = await open(join(allowed, "huge.bin"), "w");
    await handle.truncate(3 * 1024 * MB);
    await handle.close();
    const before = process.memoryUsage().arrayBuffers;
    const started = Date.now();
    await assert.rejects(load(config(), ["huge.bin"]), /3072\.0 MB/);
    assert.ok(Date.now() - started < 2000, "refused quickly");
    assert.ok(process.memoryUsage().arrayBuffers - before < 64 * MB, "nothing like the file was allocated");
  });
});

test("the total counts base64 attachments and files together, and the error carries the way around it", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "big.zip"), Buffer.alloc(600));
    const limited = config({ maxAttachmentBytes: 1000 });
    const given = [{ filename: "small.txt", content: Buffer.alloc(500).toString("base64") }];
    await assert.rejects(collectAttachmentFiles(limited, parseAttachmentPaths(["big.zip"]), given), (error) => {
      assert.match(error.message, /The attachments total/);
      assert.match(error.message, /largest is "big\.zip"/);
      assert.match(error.message, /Proton Drive MCP/);
      assert.match(error.message, /drive_upload/);
      assert.match(error.message, /drive_share_set_url/);
      assert.match(error.message, /password and an expiration/);
      assert.match(error.message, /different channel/);
      assert.match(error.message, /Nothing was sent, queued or saved/);
      return true;
    });
    // Exactly at the limit passes.
    const ok = await collectAttachmentFiles(config({ maxAttachmentBytes: 1100 }), parseAttachmentPaths(["big.zip"]), given);
    assert.equal(ok.length, 1);
  });
});

test("the error states the total and the limit in MB and names the largest file", () => {
  const items = [{ name: "a.pdf", bytes: 10 * MB }, { name: "movie.mov", bytes: 40 * MB }];
  assert.throws(() => assertAttachmentBudget(items, DEFAULT_MAX_ATTACHMENT_BYTES), (error) => {
    assert.match(error.message, /total 50\.0 MB/);
    assert.match(error.message, /25\.0 MB limit/);
    assert.match(error.message, /"movie\.mov" \(40\.0 MB\)/);
    return true;
  });
  assert.doesNotThrow(() => assertAttachmentBudget([{ name: "x", bytes: DEFAULT_MAX_ATTACHMENT_BYTES }], DEFAULT_MAX_ATTACHMENT_BYTES));
});

test("base64 attachments alone are held to the limit too", () => {
  const config = { runtime: { maxAttachmentBytes: 100 } };
  assert.doesNotThrow(() => assertAttachmentsWithinLimit(config, [{ filename: "a", content: Buffer.alloc(100).toString("base64") }]));
  assert.throws(() => assertAttachmentsWithinLimit(config, [{ filename: "a", content: Buffer.alloc(101).toString("base64") }]), /limit for one message/);
  assert.equal(DEFAULT_MAX_ATTACHMENT_BYTES, 25 * MB);
  assertAttachmentsWithinLimit({}, [{ filename: "a", content: "" }]);
});

test("collectAttachments puts base64 attachments, files and a draft's own ones together and replaces a file attached again", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "a.txt"), "first");
    const cfg = config();
    const first = await collectAttachments({ attachmentPaths: ["a.txt"], attachments: [{ filename: "inline.txt", content: Buffer.from("i").toString("base64") }] }, cfg);
    assert.deepEqual(first.map((entry) => entry.filename), ["inline.txt", "a.txt"]);
    assert.ok(first[1].sourcePath.endsWith("a.txt"));
    await writeFile(join(allowed, "a.txt"), "second");
    const again = await collectAttachments({ attachmentPaths: ["a.txt"] }, cfg, first);
    assert.deepEqual(again.map((entry) => entry.filename), ["inline.txt", "a.txt"], "no duplicate");
    assert.equal(Buffer.from(again[1].content, "base64").toString(), "second", "the new copy of the file");
    assert.equal(await collectAttachments({}, cfg), undefined, "nothing attached stays undefined");
  });
});

// ---------------------------------------------------------------- argument shape

test("attachmentPaths accepts strings and objects, and rejects everything else with a clear message", () => {
  assert.deepEqual(parseAttachmentPaths(undefined), []);
  assert.deepEqual(parseAttachmentPaths(["a.pdf", { path: "b.pdf", filename: "B.pdf", contentType: "application/pdf" }]), [
    { path: "a.pdf", filename: undefined, contentType: undefined },
    { path: "b.pdf", filename: "B.pdf", contentType: "application/pdf" },
  ]);
  assert.throws(() => parseAttachmentPaths("a.pdf"), /must be an array/);
  assert.throws(() => parseAttachmentPaths([""]), /attachmentPaths\[0\]/);
  assert.throws(() => parseAttachmentPaths([42]), /attachmentPaths\[0\]/);
  assert.throws(() => parseAttachmentPaths([{ filename: "x" }]), /attachmentPaths\[0\]/);
  assert.throws(() => parseAttachmentPaths([{ path: "a", contentType: "text/plain\r\nBcc: x" }]), /type\/subtype/);
  assert.throws(() => parseAttachmentPaths(Array.from({ length: MAX_ATTACHMENT_FILES + 1 }, (_, i) => `f${i}`)), /at most 20/);
  assert.equal(hasAttachmentPaths({ attachmentPaths: ["a"] }), true);
  assert.equal(hasAttachmentPaths({ attachmentPaths: [] }), false);
  assert.equal(hasAttachmentPaths({}), false);
});

// ---------------------------------------------------------------- configuration

async function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("PROTONMAIL_MAX_ATTACHMENT_BYTES: default when unset or empty, strict otherwise, bounded above", async () => {
  const name = "PROTONMAIL_MAX_ATTACHMENT_BYTES";
  for (const unset of [undefined, "", "  ", "${user_config.max_attachment_bytes}"]) {
    assert.equal(await withEnv({ [name]: unset }, () => parseAttachmentLimitEnv(name)), DEFAULT_MAX_ATTACHMENT_BYTES, JSON.stringify(unset));
  }
  assert.equal(await withEnv({ [name]: "1048576" }, () => parseAttachmentLimitEnv(name)), 1048576);
  assert.equal(await withEnv({ [name]: String(MAX_ATTACHMENT_BYTES_CEILING) }, () => parseAttachmentLimitEnv(name)), MAX_ATTACHMENT_BYTES_CEILING);
  for (const bad of ["abc", "0", "-5", "1.5", "25MB", "1e6", String(MAX_ATTACHMENT_BYTES_CEILING + 1), "99999999999999999999"]) {
    await assert.rejects(async () => withEnv({ [name]: bad }, () => parseAttachmentLimitEnv(name)), /PROTONMAIL_MAX_ATTACHMENT_BYTES must be a whole number/, bad);
  }
});

test("PROTONMAIL_ALLOW_ATTACH_DIR: unset or empty is off, an absolute path is kept, a relative one stops the start", async () => {
  const name = "PROTONMAIL_ALLOW_ATTACH_DIR";
  for (const unset of [undefined, "", "   ", "${user_config.attach_dir}"]) {
    assert.equal(await withEnv({ [name]: unset }, () => parseAttachDirEnv(name)), undefined, JSON.stringify(unset));
  }
  const absolute = join(tmpdir(), "attach");
  assert.equal(await withEnv({ [name]: absolute }, () => parseAttachDirEnv(name)), absolute);
  await assert.rejects(async () => withEnv({ [name]: "relative/dir" }, () => parseAttachDirEnv(name)), /must be an absolute path/);
});

test("buildConfigFromEnv carries both settings into the runtime", async () => {
  const base = { PROTONMAIL_USERNAME: "a@example.com", PROTONMAIL_PASSWORD: "x", PROTONMAIL_ALLOW_ATTACH_DIR: tmpdir(), PROTONMAIL_MAX_ATTACHMENT_BYTES: "2048" };
  const config = await withEnv(base, () => buildConfigFromEnv());
  assert.equal(config.runtime.allowAttachDir, tmpdir());
  assert.equal(config.runtime.maxAttachmentBytes, 2048);
  const defaults = await withEnv({ ...base, PROTONMAIL_ALLOW_ATTACH_DIR: undefined, PROTONMAIL_MAX_ATTACHMENT_BYTES: undefined }, () => buildConfigFromEnv());
  assert.equal(defaults.runtime.allowAttachDir, undefined);
  assert.equal(defaults.runtime.maxAttachmentBytes, DEFAULT_MAX_ATTACHMENT_BYTES);
  await assert.rejects(async () => withEnv({ ...base, PROTONMAIL_MAX_ATTACHMENT_BYTES: "lots" }, () => buildConfigFromEnv()), /PROTONMAIL_MAX_ATTACHMENT_BYTES/);
});

test("a file growing during the read is rejected instead of returning a prefix", async (t) => {
  await withDirs(async ({ allowed, config }) => {
    const path = join(allowed, "growing");
    await writeFile(path, "abc");
    const handle = await open(path);
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const read = prototype.read;
    t.mock.method(prototype, "read", async function (...args) {
      await writeFile(path, "def", { flag: "a" });
      return read.apply(this, args);
    });
    await assert.rejects(load(config(), ["growing"]), /changed while/);
  });
});

test("leading spaces select the requested file", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, " note"), "abc");
    await writeFile(join(allowed, "note"), "xyz");
    const [file] = await load(config(), [" note"]);
    assert.equal(file.content, "YWJj");
    assert.throws(() => parseAttachmentPaths(["   "]), /file path/);
  });
});

test("malformed base64 alphabet, length and padding are refused", async () => {
  for (const content of ["!!!!", "A", "A===", "YW=J", "YQ=", "YWJj=", "YQ==AAAA"]) {
    await assert.rejects(collectAttachments({ attachments: [{ filename: "report.pdf", content }] }, {}), /base64/);
  }
});

test("wrapped base64 is normalized before checking the exact byte limit", async () => {
  const config = { runtime: { maxAttachmentBytes: 6 } };
  const attachments = [{ filename: "a", content: "YWJj\r\nZGVm" }];
  const [file] = await collectAttachments({ attachments }, config);
  assert.equal(file.content, "YWJjZGVm");
  assertAttachmentsWithinLimit(config, attachments);
  assert.throws(() => assertAttachmentsWithinLimit({ runtime: { maxAttachmentBytes: 5 } }, attachments), /limit for one message/);
});

test("different casing replaces the same file within budget but preserves distinct files", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "a.txt"), "abc");
    const first = await collectAttachments({ attachmentPaths: ["a.txt"] }, config());
    await writeFile(join(allowed, "A.txt"), "xyz");
    const [lower] = await load(config(), ["a.txt"]);
    const same = lower.content === "eHl6";
    const updated = await collectAttachments({ attachmentPaths: ["A.txt"] }, config({ maxAttachmentBytes: same ? 3 : 6 }), first);
    assert.equal(updated.length, same ? 1 : 2);
    assert.equal(updated.at(-1).content, "eHl6");
    if (same) {
      // Older drafts kept the caller's spelling even when the real path differed.
      const legacy = { ...first[0], sourcePath: join(dirname(first[0].sourcePath), "A.txt") };
      const replaced = await collectAttachments({ attachmentPaths: ["a.txt"] }, config({ maxAttachmentBytes: 3 }), [legacy]);
      assert.equal(replaced.length, 1);
    }
  });
});

test("an absolute Windows attachment path can differ in drive and directory case", { skip: process.platform !== "win32" }, async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "invoice.pdf"), "abc");
    const directory = allowed.replace(/^[a-z]/i, (drive) => drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()).replace(/allowed$/, "ALLOWED");
    const [file] = await load(config(), [join(directory, "invoice.pdf")]);
    assert.equal(file.content, "YWJj");
  });
});

// ---------------------------------------------------------------- the Drive handoff plan

const overLimit = async (work) => {
  let found;
  await assert.rejects(work, (error) => { found = error.data.driveHandoff; return true; });
  return found;
};

test("the plan lists every attachment, a path only for those from disk, and suggests a new folder in the configured one", async () => {
  await withDirs(async ({ allowed, config }) => {
    await writeFile(join(allowed, "big.zip"), "0123456789");
    const cfg = config({ maxAttachmentBytes: 10, driveFolder: "Outgoing/Big/" });
    const attempt = () => collectAttachments({ attachmentPaths: ["big.zip"], attachments: [{ filename: "inline.txt", content: Buffer.from("abc").toString("base64") }] }, cfg);
    const plan = await overLimit(attempt);
    assert.equal(plan.limitBytes, 10);
    assert.equal(plan.totalBytes, 13);
    const [inline, disk] = plan.files;
    assert.deepEqual(inline, { name: "inline.txt", bytes: 3, sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
    assert.ok(disk.path.endsWith("big.zip"));
    assert.equal(disk.sha256, "84d89877f0d4041efb6bf91a16f0248f2fd573e6af05c19f96bedb9f882f7882");
    assert.match(plan.destinationFolder, /^\/my-files\/Outgoing\/Big\/\d{4}-\d{2}-\d{2}-[0-9a-f]{6}$/);
    assert.notEqual((await overLimit(attempt)).destinationFolder, plan.destinationFolder);
    assert.deepEqual(plan.steps.map((step) => step.tool), [undefined, "drive_share_status", "drive_mkdir", "drive_upload", "drive_share_set_url", "drive_share_status", "create_draft", undefined]);
    assert.match(plan.steps[3].instruction, /without a path/);
  });
});

test("a file too big to hash is listed without a sha256 and is not read", async () => {
  await withDirs(async ({ allowed, config }) => {
    const handle = await open(join(allowed, "huge.bin"), "w");
    await handle.truncate(MAX_ATTACHMENT_BYTES_CEILING + 1);
    await handle.close();
    const plan = await overLimit(() => load(config(), ["huge.bin"]));
    assert.equal(plan.files[0].bytes, MAX_ATTACHMENT_BYTES_CEILING + 1);
    assert.equal(plan.files[0].sha256, undefined);
    assert.doesNotMatch(plan.steps[2].instruction, /without a path/);
  });
});
