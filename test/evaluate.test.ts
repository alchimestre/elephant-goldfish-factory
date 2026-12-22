import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { parseFactoryConfig } from "../src/config.ts";
import type { RunContext, Spec } from "../src/context.ts";
import { FactoryDb } from "../src/db.ts";
import { EVALUATE_REPORT_FILE } from "../src/evaluate-report.ts";
import { GiveUpError, ParkedError } from "../src/errors.ts";
import { activateExtensions, EMPTY_EXTENSIONS } from "../src/extensions/set.ts";
import { git, headSha, type GitContext } from "../src/git.ts";
import type { Harness, TurnResult } from "../src/harness/harness.ts";
import { loadModels } from "../src/models.ts";
import { evaluatePhase } from "../src/phases/evaluate.ts";
import { RunState } from "../src/run-state.ts";
import type { Task } from "../src/tasks.ts";
import { activateSandbox, sandbox } from "./support/run-fixture.ts";

const SPEC_PATH = "docs/specs/EGF-1-clamp.md";
const TASK: Task = { title: "Add clamp", files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
const SPEC: Spec = { path: SPEC_PATH, acceptanceIds: new Set(["AC-1"]) };
const CONFIG_TEXT = `
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
diff_cap_lines: 20
`;

const created: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  activateExtensions(EMPTY_EXTENSIONS, "");
  closers.splice(0).forEach((close) => close());
  created.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const turn = (summary: string): TurnResult => ({ status: "ok", summary, costUsd: 0.01, inputTokens: 1, outputTokens: 1, durationMs: 1 });
const verdict = (met: boolean) => `\`\`\`json\n${JSON.stringify({ checks: [met ? { id: "AC-1", met, evidence: "src/numbers.ts:1" } : { id: "AC-1", met, note: "no bounds check" }] })}\n\`\`\``;

function fakeReviewers(replies: string[]): { harness: Harness; started: () => number } {
  let started = 0;
  const harness: Harness = {
    start: () => ({ send: async () => turn(replies[started++] ?? replies.at(-1)!), kill: async () => {}, close: async () => {} }),
  };
  return { harness, started: () => started };
}

function committingReviewer(replies: string[]): Harness {
  let started = 0;
  return {
    start: ({ worktree }) => ({
      send: async () => {
        const worktreeGit: GitContext = { cwd: worktree, sshCommand: "" };
        writeFileSync(join(worktree, "src/numbers.ts"), `export const clamp = ${started + 2};\n`);
        git(worktreeGit, ["-c", "user.name=r", "-c", "user.email=r@example.invalid", "commit", "-q", "-am", "reviewer edit"]);
        return turn(replies[started++] ?? replies.at(-1)!);
      },
      kill: async () => {},
      close: async () => {},
    }),
  };
}

function setup(reviewerReplies: string[], extraFiles: Record<string, string> = {}, suiteResults: boolean[] = []) {
  activateSandbox(sandbox({}, suiteResults));
  const root = mkdtempSync(join(tmpdir(), "egf-evaluate-test-"));
  created.push(root);
  const origin: GitContext = { cwd: join(root, "origin"), sshCommand: "" };
  mkdirSync(origin.cwd);
  git(origin, ["init", "-q", "-b", "main"]);
  writeFileSync(join(origin.cwd, "README.md"), "x\n");
  git(origin, ["add", "-A"]);
  git(origin, ["commit", "-q", "-m", "base"]);
  const worktree = join(root, "worktree");
  git({ cwd: root, sshCommand: "" }, ["clone", "-q", origin.cwd, worktree]);
  const clone: GitContext = { cwd: worktree, sshCommand: "" };
  const files = { [SPEC_PATH]: "AC-1: clamps\n", "src/numbers.ts": "export const clamp = 1;\n", "test/numbers.test.ts": "// AC-1\n", ...extraFiles };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(worktree, path, ".."), { recursive: true });
    writeFileSync(join(worktree, path), text);
  }
  git(clone, ["add", "-A"]);
  git(clone, ["commit", "-q", "-m", "change"]);
  const reviewers = fakeReviewers(reviewerReplies);
  const db = new FactoryDb(join(root, "factory.sqlite"));
  db.createRun({ id: "run-1", repoUrl: origin.cwd, requestKey: "EGF-1", requestTitle: "Add clamp" });
  closers.push(() => db.close());
  const context = {
    id: "run-1",
    dir: root,
    worktree,
    repoUrl: origin.cwd,
    git: clone,
    db,
    state: new RunState(db, "run-1"),
    models: loadModels(),
    env: { anthropicToken: "unused" },
    config: parseFactoryConfig(CONFIG_TEXT),
    harnesses: { codeReviewer: reviewers.harness },
  } as unknown as RunContext;
  return { context, root, reviewers };
}

test("three passing reviewers pass the evaluation and the report is written", async () => {
  const { context, root, reviewers } = setup([verdict(true)]);
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, true);
  assert.equal(reviewers.started(), 3);
  assert.match(readFileSync(join(root, EVALUATE_REPORT_FILE), "utf8"), /^# Evaluate report: passed/);
});

test("one reviewer marking a check unmet blocks the merge", async () => {
  const { context, root } = setup([verdict(true), verdict(false), verdict(true)]);
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, false);
  assert.match(report.summary, /reviewer 2 marked AC-1 unmet: no bounds check/);
  assert.match(readFileSync(join(root, EVALUATE_REPORT_FILE), "utf8"), /UNMET/);
});

test("a file outside the task list blocks before any reviewer runs", async () => {
  const { context, reviewers } = setup([verdict(true)], { "src/other.ts": "export {};\n" });
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, false);
  assert.match(report.summary, /files only in the task list failed: src\/other\.ts/);
  assert.equal(reviewers.started(), 0);
});

test("a test that names no acceptance check ID blocks", async () => {
  const { context } = setup([verdict(true)], { "test/numbers.test.ts": "// nothing\n" });
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.match(report.summary, /AC-1 is named by no new or changed test/);
});

test("a diff over the cap gives the run up", async () => {
  const bigChange = { "src/numbers.ts": `${"export const x = 1;\n".repeat(30)}` };
  const { context, root } = setup([verdict(true)], bigChange);
  await assert.rejects(evaluatePhase(context, SPEC, [TASK]), (error) => error instanceof GiveUpError && /split the request/.test(error.message));
  assert.match(readFileSync(join(root, EVALUATE_REPORT_FILE), "utf8"), /blocked/);
});

test("a reviewer that never returns a usable verdict blocks", async () => {
  const { context } = setup(["no json here"]);
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, false);
  assert.match(report.summary, /reviewer 1 gave no usable verdict/);
});

test("a reviewer that commits cannot change what merges", async () => {
  const { context } = setup([verdict(true)]);
  const headBefore = headSha(context.git);
  const treeBefore = git(context.git, ["rev-parse", "HEAD^{tree}"]);
  (context.harnesses as { codeReviewer: Harness }).codeReviewer = committingReviewer([verdict(true)]);
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, true);
  assert.equal(headSha(context.git), headBefore);
  assert.equal(git(context.git, ["rev-parse", "HEAD^{tree}"]), treeBefore);
  assert.equal(readFileSync(join(context.worktree, "src/numbers.ts"), "utf8"), "export const clamp = 1;\n");
});

test("a conflict marker line added by the diff blocks before any reviewer runs", async () => {
  const marked = { "docs/notes.md": "text\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n" };
  const { context, reviewers } = setup([verdict(true)], marked);
  const report = await evaluatePhase(context, SPEC, [{ ...TASK, files: [...TASK.files, "docs/notes.md"] }]);
  assert.equal(report.passed, false);
  assert.match(report.summary, /no conflict markers added failed: docs\/notes\.md: <<<<<<< HEAD/);
  assert.equal(reviewers.started(), 0);
});

test("a red suite on a green main blocks the run with the suite output", async () => {
  const { context } = setup([verdict(true)], {}, [false, true]);
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, false);
  assert.match(report.summary, /full suite green on the rebased branch failed/);
});

test("a red suite on a red main parks the run as repository_paused instead of blocking it", async () => {
  const { context, reviewers } = setup([verdict(true)], {}, [false, false]);
  await assert.rejects(evaluatePhase(context, SPEC, [TASK]), (error: unknown) => error instanceof ParkedError && error.reason === "repository_paused");
  assert.equal(reviewers.started(), 0);
});

test("a committed symlink named like a test is not followed", async () => {
  const { context } = setup([verdict(true)]);
  symlinkSync("/dev/zero", join(context.worktree, "test/zero.test.ts"));
  git(context.git, ["add", "-A"]);
  git(context.git, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "link"]);
  const report = await evaluatePhase(context, SPEC, [TASK]);
  assert.equal(report.passed, false);
  assert.match(report.summary, /files only in the task list/);
});
