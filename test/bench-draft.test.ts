import assert from "node:assert/strict";
import { test } from "node:test";
import { batchSizes } from "../src/bench/draft.ts";
import { parseCodeReviewBatch, parseImplementerBatch, parsePlanReviewBatch } from "../src/bench/draft-parse.ts";

const GLOBS = ["test/**/*.test.ts"];
const SPEC = "# Spec\n\n1. AC-1: does a\n2. AC-2: does b\n";
const reply = (items: unknown[]) => `ok\n\`\`\`json\n${JSON.stringify({ items })}\n\`\`\``;

const implementer = {
  title: "Add a",
  spec: SPEC,
  files: ["src/a.ts", "test/a.test.ts"],
  acceptance: ["AC-1", "AC-2"],
  tests: ["test/a.test.ts"],
  hidden_tests: [{ path: "test/hidden/a.test.ts", content: "x" }],
  expected_checks: ["a works"],
};

const planList = {
  title: "List",
  spec: SPEC,
  task_list: [
    { title: "one", files: ["src/a.ts", "test/a.test.ts"], acceptance: ["AC-1"], tests: ["test/a.test.ts"] },
    { title: "two", files: ["src/b.ts", "test/b.test.ts"], acceptance: ["AC-2"], tests: ["test/b.test.ts"] },
  ],
  seeded_defects: [{ task: 2, description: "reads a file task one never creates" }],
};

const change = { title: "Change", spec: SPEC, acceptance: ["AC-1", "AC-2"], files: [{ path: "src/a.ts", content: "x" }], seeded_defects: [{ check: "AC-2", description: "untested" }] };

test("batches split a total as evenly as possible under the cap", () => {
  assert.deepEqual(batchSizes(20, 10), [10, 10]);
  assert.deepEqual(batchSizes(15, 10), [8, 7]);
  assert.deepEqual(batchSizes(5, 10), [5]);
});

test("a valid implementer batch parses; hidden tests outside the hidden directory are rejected", () => {
  assert.equal(parseImplementerBatch(reply([implementer]), 1, GLOBS).length, 1);
  const outside = { ...implementer, hidden_tests: [{ path: "test/a.test.ts", content: "x" }] };
  assert.throws(() => parseImplementerBatch(reply([outside]), 1, GLOBS), /must sit under test\/hidden\//);
  assert.throws(() => parseImplementerBatch(reply([implementer]), 2, GLOBS), /exactly 2 items/);
});

test("an implementer spec check missing from acceptance is rejected", () => {
  const uncovered = { ...implementer, acceptance: ["AC-1"] };
  assert.throws(() => parseImplementerBatch(reply([uncovered]), 1, GLOBS), /AC-2 is not in acceptance/);
});

test("plan-review items need seeded defects exactly when they are not clean, each on its own task", () => {
  assert.equal(parsePlanReviewBatch(reply([planList]), 1, false).length, 1);
  assert.throws(() => parsePlanReviewBatch(reply([planList]), 1, true), /clean item must have no seeded defects/);
  assert.throws(() => parsePlanReviewBatch(reply([{ ...planList, seeded_defects: [] }]), 1, false), /at least one seeded defect/);
  const twice = { ...planList, seeded_defects: [{ task: 2, description: "a" }, { task: 2, description: "b" }] };
  assert.throws(() => parsePlanReviewBatch(reply([twice]), 1, false), /same task/);
  const missing = { ...planList, seeded_defects: [{ task: 3, description: "a" }] };
  assert.throws(() => parsePlanReviewBatch(reply([missing]), 1, false), /names a task the list does not have/);
});

test("code-review seeded defects must name a check of the change", () => {
  assert.equal(parseCodeReviewBatch(reply([change]), 1, false).length, 1);
  const stray = { ...change, seeded_defects: [{ check: "AC-9", description: "x" }] };
  assert.throws(() => parseCodeReviewBatch(reply([stray]), 1, false), /AC-9/);
  assert.throws(() => parseCodeReviewBatch(reply([change]), 1, true), /clean item must have no seeded defects/);
});
