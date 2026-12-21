import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptanceIdsIn, extractJsonBlock, parseTaskList, type TaskListContext } from "../src/tasks.ts";

const CONTEXT: TaskListContext = {
  specAcceptanceIds: new Set(["AC-1", "AC-2"]),
  testGlobs: ["test/**/*.test.ts"],
  protectedPaths: ["docs/specs/EGF-1-clamp.md"],
};

function reply(task: object): string {
  return `Here is the plan.\n\n\`\`\`json\n${JSON.stringify({ diff_estimate_lines: 10, tasks: [task] })}\n\`\`\`\n`;
}

const GOOD_TASK = {
  title: "Add clamp",
  files: ["src/numbers.ts", "test/numbers.test.ts"],
  acceptance: ["AC-1", "AC-2"],
  tests: ["test/numbers.test.ts"],
};

test("a valid task list parses", () => {
  const { tasks, diffEstimateLines } = parseTaskList(reply(GOOD_TASK), CONTEXT);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0]?.files, GOOD_TASK.files);
  assert.equal(diffEstimateLines, 10);
});

test("a task list without a diff estimate is rejected", () => {
  const noEstimate = `\`\`\`json\n${JSON.stringify({ tasks: [GOOD_TASK] })}\n\`\`\``;
  assert.throws(() => parseTaskList(noEstimate, CONTEXT), /diff_estimate_lines/);
});

test("the last fenced json block wins", () => {
  const text = '```json\n{"tasks": []}\n```\nrevised:\n```json\n{"a": 1}\n```';
  assert.deepEqual(extractJsonBlock(text), { a: 1 });
});

test("a reply without a json block is rejected", () => {
  assert.throws(() => parseTaskList("no block here", CONTEXT), /no fenced json block/);
});

test("invalid JSON in the block is rejected", () => {
  assert.throws(() => parseTaskList("```json\n{nope\n```", CONTEXT), /not valid JSON/);
});

test("a task with no tests is rejected", () => {
  assert.throws(() => parseTaskList(reply({ ...GOOD_TASK, tests: [] }), CONTEXT), /tests/);
});

test("an acceptance check the spec does not define is rejected", () => {
  assert.throws(() => parseTaskList(reply({ ...GOOD_TASK, acceptance: ["AC-1", "AC-9"] }), CONTEXT), /AC-9/);
});

test("a spec acceptance check no task covers is rejected", () => {
  assert.throws(() => parseTaskList(reply({ ...GOOD_TASK, acceptance: ["AC-1"] }), CONTEXT), /no task covers AC-2/);
});

test("a test file missing from the task's files is rejected", () => {
  assert.throws(() => parseTaskList(reply({ ...GOOD_TASK, files: ["src/numbers.ts"] }), CONTEXT), /outside its files/);
});

test("a test that matches no test glob is rejected", () => {
  const task = { ...GOOD_TASK, files: ["src/numbers.ts", "src/check.ts"], tests: ["src/check.ts"] };
  assert.throws(() => parseTaskList(reply(task), CONTEXT), /matches no test glob/);
});

test("protected paths and the spec cannot be listed", () => {
  const withFile = (file: string) => reply({ ...GOOD_TASK, files: [...GOOD_TASK.files, file] });
  assert.throws(() => parseTaskList(withFile(".factory/config.yaml"), CONTEXT), /protected path/);
  assert.throws(() => parseTaskList(withFile("docs/specs/EGF-1-clamp.md"), CONTEXT), /protected path/);
});

test("a path that leaves the repository is rejected", () => {
  assert.throws(() => parseTaskList(reply({ ...GOOD_TASK, files: ["../escape.ts", ...GOOD_TASK.files] }), CONTEXT), /inside the repository/);
});

test("acceptance checks are collected from the spec text", () => {
  assert.deepEqual([...acceptanceIdsIn("AC-1: a\nAC-2: b\nsee AC-1 again\nNOTAC-3")].sort(), ["AC-1", "AC-2"]);
});
