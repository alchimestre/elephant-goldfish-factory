import assert from "node:assert/strict";
import { test } from "node:test";
import { lineDiff } from "../src/line-diff.ts";

test("identical text has no diff", () => {
  assert.equal(lineDiff("a\nb\n", "a\nb\n"), "");
});

test("a changed line shows as a removal and an addition at its line numbers", () => {
  assert.equal(lineDiff("a\nb\nc", "a\nB\nc"), "@@ -2 +2 @@\n-b\n+B");
});

test("separate edits make separate hunks", () => {
  assert.equal(lineDiff("a\nb\nc\nd\ne", "a\nB\nc\nd\nE"), "@@ -2 +2 @@\n-b\n+B\n@@ -5 +5 @@\n-e\n+E");
});

test("a new file is all additions and a removed file all removals", () => {
  assert.equal(lineDiff("", "x\ny"), "@@ -1 +1 @@\n+x\n+y");
  assert.equal(lineDiff("x\ny", ""), "@@ -1 +1 @@\n-x\n-y");
});

test("an inserted line keeps the following lines aligned", () => {
  assert.equal(lineDiff("a\nc", "a\nb\nc"), "@@ -2 +2 @@\n+b");
});
