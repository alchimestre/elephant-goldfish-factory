import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedChanges, changesOutsideTask, testsNotChanged } from "../src/changes.ts";
import { parseFactoryConfig } from "../src/config.ts";
import type { Task } from "../src/tasks.ts";

const CONFIG = parseFactoryConfig(`
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
manifest_paths: [package.json]
lockfile_paths: [package-lock.json]
`);

const TASK: Task = {
  title: "Add clamp",
  files: ["src/numbers.ts", "test/numbers.test.ts"],
  acceptance: ["AC-1"],
  tests: ["test/numbers.test.ts"],
};

test("files outside the task's list are reported", () => {
  const outside = changesOutsideTask(["src/numbers.ts", "src/strings.ts", "README.md"], allowedChanges(TASK, CONFIG));
  assert.deepEqual(outside, ["src/strings.ts", "README.md"]);
});

test("changes inside the list pass", () => {
  assert.deepEqual(changesOutsideTask(TASK.files, allowedChanges(TASK, CONFIG)), []);
});

test("a lockfile is allowed only when the task lists the manifest", () => {
  assert.deepEqual(changesOutsideTask(["package-lock.json"], allowedChanges(TASK, CONFIG)), ["package-lock.json"]);
  const withManifest = { ...TASK, files: [...TASK.files, "package.json"] };
  assert.deepEqual(changesOutsideTask(["package-lock.json"], allowedChanges(withManifest, CONFIG)), []);
});

test("a named test that was not changed is reported", () => {
  assert.deepEqual(testsNotChanged(TASK, ["src/numbers.ts"]), ["test/numbers.test.ts"]);
  assert.deepEqual(testsNotChanged(TASK, TASK.files), []);
});
