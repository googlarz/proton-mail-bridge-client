import assert from "node:assert/strict";
import test from "node:test";
import { createTextResult } from "../dist/tools/results.js";
import { trimThreadsToBudget } from "../dist/tools/merge.js";
import { CORE_TOOL_NAMES, isToolListed, listedTools } from "../dist/tools/definitions.js";

function withEnv(values, run) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

test("tool result text is compact JSON", () => {
  assert.equal(createTextResult({ emails: [{ id: "INBOX::1" }] }).content[0].text, '{"emails":[{"id":"INBOX::1"}]}');
});

test("PROTONMAIL_THREAD_LIST_MAX_CHARS caps thread lists; nonsense keeps the default", () => {
  const threads = Array.from({ length: 100 }, (_, i) => ({ id: i, text: "x".repeat(980) }));
  withEnv({ PROTONMAIL_THREAD_LIST_MAX_CHARS: "5000" }, () => assert.equal(trimThreadsToBudget(threads).threads.length, 5));
  withEnv({ PROTONMAIL_THREAD_LIST_MAX_CHARS: "lots" }, () => assert.equal(trimThreadsToBudget(threads).threads.length, 60));
  withEnv({ PROTONMAIL_THREAD_LIST_MAX_CHARS: "10" }, () => assert.equal(trimThreadsToBudget(threads).threads.length, 5, "kept at the 5,000 minimum"));
});

test("PROTONMAIL_TOOLS lists exactly the named tools and profiles, and wins over the profile", () => {
  withEnv({ PROTONMAIL_TOOLS: "core, bulk_move,no_such_tool", PROTONMAIL_TOOLSET: undefined, PROTONMAIL_TOOL_TIER: "full" }, () => {
    const names = new Set(listedTools().map((tool) => tool.name));
    assert.deepEqual(names, new Set([...CORE_TOOL_NAMES, "bulk_move"]));
    assert.equal(isToolListed("send_email"), false);
  });
  withEnv({ PROTONMAIL_TOOLS: "no_such_tool", PROTONMAIL_TOOLSET: "full" }, () => assert.equal(listedTools().length, 0, "fail-closed"));
  withEnv({ PROTONMAIL_TOOLS: "full", PROTONMAIL_TOOLSET: "core" }, () => assert.equal(isToolListed("send_email"), true));
  withEnv({ PROTONMAIL_TOOLS: "", PROTONMAIL_TOOLSET: "core" }, () => assert.equal(isToolListed("send_email"), false, "empty: the profile applies"));
});
