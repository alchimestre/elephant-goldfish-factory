import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptanceIdsNotNamed, addedConflictMarkers, codeLinesChanged, filesOutsideTaskList, protectedPathChanges, testRemovals } from "../src/code-checks.ts";
import { parseFactoryConfig } from "../src/config.ts";
import type { FileDiff } from "../src/git.ts";
import type { Task } from "../src/tasks.ts";

const CONFIG = parseFactoryConfig(`
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
protected_paths: [infra/]
manifest_paths: [package.json]
lockfile_paths: [package-lock.json]
`);

const SPEC = "docs/specs/EGF-1-clamp.md";

const TASKS: Task[] = [
  { title: "Add clamp", files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1", "AC-2"], tests: ["test/numbers.test.ts"] },
];

const file = (path: string, added: number, removed = 0, deleted = false): FileDiff => ({ path, added, removed, deleted });

test("a patch's added conflict markers are listed with their file, whatever the marker length", () => {
  const patch = [
    "diff --git a.md a.md",
    "--- a.md",
    "+++ a.md",
    "@@ -1 +1,5 @@",
    "+<<<<<<<<< ours",
    "+text",
    "+========",
    "+>>>>>>>>",
    " >>>>>>> a context line is not added",
    "-<<<<<<< a removed line is not added",
    "+==not a marker",
    "diff --git b.md b.md",
    "--- b.md",
    "+++ b.md",
    "@@ -0,0 +1 @@",
    "+=======",
  ].join("\n");
  assert.deepEqual(addedConflictMarkers(patch), ["a.md: <<<<<<<<< ours", "a.md: ========", "a.md: >>>>>>>>", "b.md: ======="]);
});

test("files outside the task list are reported; the spec is allowed", () => {
  const outside = filesOutsideTaskList([SPEC, "src/numbers.ts", "src/other.ts"], TASKS, CONFIG, SPEC);
  assert.deepEqual(outside, ["src/other.ts"]);
});

test("a lockfile is allowed only when a task lists the manifest", () => {
  assert.deepEqual(filesOutsideTaskList(["package-lock.json"], TASKS, CONFIG, SPEC), ["package-lock.json"]);
  const withManifest = [{ ...TASKS[0]!, files: [...TASKS[0]!.files, "package.json"] }];
  assert.deepEqual(filesOutsideTaskList(["package-lock.json"], withManifest, CONFIG, SPEC), []);
});

test("changes under .factory/ and configured protected paths are reported", () => {
  const changed = [".factory/config.yaml", "infra/main.tf", "infrastructure/x.ts", "src/numbers.ts"];
  assert.deepEqual(protectedPathChanges(changed, CONFIG), [".factory/config.yaml", "infra/main.tf"]);
});

test("the cap counts added and removed code lines, not the spec or tests", () => {
  const diff = [file(SPEC, 50), file("test/numbers.test.ts", 80, 5), file("src/numbers.ts", 10, 3), file("src/b.ts", 4)];
  assert.equal(codeLinesChanged(diff, SPEC, CONFIG.test_globs), 17);
});

test("a deleted test or a test that loses lines is reported unless a task lists it", () => {
  const diff = [file("test/old.test.ts", 0, 12, true), file("test/kept.test.ts", 3, 1), file("test/new.test.ts", 9), file("test/numbers.test.ts", 2, 2)];
  assert.deepEqual(testRemovals(diff, CONFIG.test_globs, TASKS), ["test/old.test.ts is deleted", "test/kept.test.ts loses 1 line(s)"]);
});

test("a deleted empty test file is still reported", () => {
  assert.deepEqual(testRemovals([file("test/empty.test.ts", 0, 0, true)], CONFIG.test_globs, TASKS), ["test/empty.test.ts is deleted"]);
});

test("acceptance IDs no test names are reported", () => {
  const texts = ['test("AC-1: clamps", () => {})', "// AC-10 only"];
  assert.deepEqual(acceptanceIdsNotNamed(["AC-1", "AC-2", "AC-1"], texts), ["AC-2"]);
});
