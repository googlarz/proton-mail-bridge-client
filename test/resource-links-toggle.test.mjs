import assert from "node:assert/strict";
import test from "node:test";
import { createTextResult } from "../dist/tools/results.js";

const sources = [{ uri: "protonmail://thread/t1", name: "t1", title: "Hello" }];

test("resource links are kept by default and dropped with PROTONMAIL_RESOURCE_LINKS=false", () => {
  delete process.env.PROTONMAIL_RESOURCE_LINKS;
  assert.deepEqual(createTextResult({ id: "t1" }, false, sources).content.map((c) => c.type), ["text", "resource_link"]);
  process.env.PROTONMAIL_RESOURCE_LINKS = "false";
  try {
    const result = createTextResult({ id: "t1" }, false, sources);
    assert.deepEqual(result.content.map((c) => c.type), ["text"]);
    assert.deepEqual(result.structuredContent, { id: "t1" }, "structured content is unchanged");
  } finally {
    delete process.env.PROTONMAIL_RESOURCE_LINKS;
  }
});
