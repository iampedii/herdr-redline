import test from "node:test";
import assert from "node:assert/strict";
import { tokens } from "../mods/redline/highlight.js";

test("code after a closed block comment is still highlighted", () => {
  const line = "/* units */ const n = 5; /* end */";
  const spans = tokens(line, "js");
  assert.equal(spans.map(s => s.text).join(""), line);
  assert.deepEqual(spans.filter(s => s.kind).map(s => [s.text, s.kind]), [
    ["/* units */", "com"], ["const", "kw"], ["5", "num"], ["/* end */", "com"],
  ]);
});

test("unclosed block and line comments keep the rest of the row", () => {
  assert.deepEqual(tokens("/* open", "js"), [{ text: "/* open", kind: "com" }]);
  assert.deepEqual(tokens("// */ end", "js"), [{ text: "// */ end", kind: "com" }]);
});

test("delimiters in quoted strings are not comments", () => {
  const spans = tokens('"/* literal */" /* actual */ return', "js");
  assert.deepEqual(spans.filter(s => s.kind).map(s => s.kind), ["str", "com", "kw"]);
});
