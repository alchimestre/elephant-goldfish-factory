import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { parseFactoryConfig } from "../src/config.ts";
import type { CommandOutput } from "../src/container.ts";
import type { Elephant, RunContext, Spec } from "../src/context.ts";
import { FactoryDb } from "../src/db.ts";
import { GiveUpError } from "../src/errors.ts";
import { EMPTY_EXTENSIONS, activateExtensions, activeExtensions } from "../src/extensions/set.ts";
import { git, headSha, headTree, type GitContext } from "../src/git.ts";
import type { Harness, TurnResult } from "../src/harness/harness.ts";
import { loadModels } from "../src/models.ts";
import { evaluatePhase, type EvaluateRerun } from "../src/phases/evaluate.ts";
import { mergePhase } from "../src/phases/merge.ts";
import { evaluateStep } from "../src/run.ts";
import { RunState } from "../src/run-state.ts";
import type { Task } from "../src/tasks.ts";

const SPEC: Spec = { path: "docs/specs/EGF-1-clamp.md", acceptanceIds: new Set(["AC-1"]) };
const TASK: Task = { title: "Add clamp", files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
const CONFIG_TEXT = `
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
diff_cap_lines: 20
`;
const BASE_NUMBERS = `${Array.from({ length: 12 }, (_, line) => `// line ${line + 1}`).join("\n")}\n`;
const BRANCH_NUMBERS = BASE_NUMBERS.replace("// line 1\n", "export const clamp = 1;\n");
const REVIEWERS = 3;
const PASSING = `\`\`\`json\n${JSON.stringify({ checks: [{ id: "AC-1", met: true, evidence: "src/numbers.ts:1" }] })}\n\`\`\``;
const PASSED: CommandOutput = { ok: true, output: "", durationMs: 1, timedOut: false };

const created: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  activateExtensions(EMPTY_EXTENSIONS, "");
  closers.splice(0).forEach((close) => close());
  created.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const turn = (summary: string): TurnResult => ({ status: "ok", summary, costUsd: 0.01, inputTokens: 1, outputTokens: 1, durationMs: 1 });

interface Fixture {
  context: RunContext;
  origin: string;
  reviewersStarted: () => number;
  implementersStarted: () => number;
  pushUpstream: (files: Record<string, string>) => void;
  onSuite: (hook: () => void) => void;
  mainFile: (path: string) => string;
  reevaluate: (rerun: EvaluateRerun) => Promise<void>;
  evaluateFirst: () => Promise<void>;
}

function setup(implement: (worktree: string) => void = () => {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "egf-merge-redo-test-"));
  created.push(root);
  const at = (cwd: string): GitContext => ({ cwd, sshCommand: "" });
  const origin = join(root, "origin.git");
  git(at(root), ["init", "-q", "--bare", "-b", "main", origin]);
  const seed = join(root, "seed");
  mkdirSync(join(seed, "src"), { recursive: true });
  git(at(seed), ["init", "-q", "-b", "main"]);
  writeFileSync(join(seed, "src/numbers.ts"), BASE_NUMBERS);
  git(at(seed), ["add", "-A"]);
  git(at(seed), ["commit", "-q", "-m", "base"]);
  git(at(seed), ["push", "-q", origin, "HEAD:refs/heads/main"]);
  const worktree = join(root, "worktree");
  git(at(root), ["clone", "-q", origin, worktree]);
  const branchFiles = { [SPEC.path]: "AC-1: clamps\n", "src/numbers.ts": BRANCH_NUMBERS, "test/numbers.test.ts": "// AC-1\n" };
  writeBranch(worktree, branchFiles);
  git(at(worktree), ["add", "-A"]);
  git(at(worktree), ["commit", "-q", "-m", "change"]);

  let reviewers = 0;
  let implementers = 0;
  let suiteHook = () => {};
  const harnesses = {
    codeReviewer: { start: () => ({ send: async () => (reviewers += 1, turn(PASSING)), kill: async () => {}, close: async () => {} }) } satisfies Harness,
    implementer: { start: ({ worktree: dir }) => ({ send: async () => (implementers += 1, implement(dir), turn("resolved")), kill: async () => {}, close: async () => {} }) } satisfies Harness,
  };
  activateExtensions({ ...EMPTY_EXTENSIONS, sandbox: { owner: "test", value: { ensureImage: async () => {}, install: async () => PASSED, test: async () => (suiteHook(), PASSED) } } }, root);
  const db = new FactoryDb(join(root, "factory.sqlite"));
  db.createRun({ id: "run-1", repoUrl: origin, requestKey: "EGF-1", requestTitle: "Add clamp" });
  db.updateRun("run-1", { specPath: SPEC.path });
  writeFileSync(join(root, "tasks.json"), JSON.stringify({ diff_estimate_lines: 5, tasks: [TASK] }));
  closers.push(() => db.close());
  const context = {
    id: "run-1",
    dir: root,
    worktree,
    repoUrl: origin,
    git: at(worktree),
    db,
    state: new RunState(db, "run-1"),
    models: loadModels(),
    env: { anthropicToken: "unused" },
    config: parseFactoryConfig(CONFIG_TEXT),
    request: { key: "EGF-1", title: "Add clamp", body: "" },
    reporter: { assertNotCanceled() {}, phase() {} },
    harnesses,
  } as unknown as RunContext;
  const upstream = join(root, "upstream");
  const pushUpstream = (files: Record<string, string>) => {
    if (!existsSync(upstream)) git(at(root), ["clone", "-q", origin, upstream]);
    git(at(upstream), ["fetch", "-q", "origin", "main"]);
    git(at(upstream), ["reset", "-q", "--hard", "FETCH_HEAD"]);
    writeBranch(upstream, files);
    git(at(upstream), ["add", "-A"]);
    git(at(upstream), ["commit", "-q", "-m", "upstream"]);
    git(at(upstream), ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  };
  const reevaluate = async (rerun: EvaluateRerun) => {
    const report = await evaluatePhase(context, SPEC, [TASK], rerun);
    if (!report.passed) throw new GiveUpError("evaluate", report.summary);
    context.state.recordEvaluated(headSha(context.git), headTree(context.git));
  };
  return {
    context,
    origin,
    reviewersStarted: () => reviewers,
    implementersStarted: () => implementers,
    pushUpstream,
    onSuite: (hook) => (suiteHook = hook),
    mainFile: (path) => git(at(worktree), ["show", `origin/main:${path}`]),
    reevaluate,
    evaluateFirst: async () => {
      await evaluatePhase(context, SPEC, [TASK]);
      context.state.recordEvaluated(headSha(context.git), headTree(context.git));
    },
  };
}

function writeBranch(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function fetchedMainFile(fixture: Fixture, path: string): string {
  git(fixture.context.git, ["fetch", "-q", "origin", "main"]);
  return fixture.mainFile(path);
}

test("main moved before the merge with no overlap: rebase, rerun the checks, keep the reviews", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  assert.equal(fixture.reviewersStarted(), REVIEWERS);
  fixture.pushUpstream({ "docs/other.md": "unrelated\n" });
  await mergePhase(fixture.context, SPEC, fixture.reevaluate);
  assert.equal(fixture.reviewersStarted(), REVIEWERS);
  assert.equal(fetchedMainFile(fixture, "docs/other.md"), "unrelated\n");
  assert.equal(fixture.mainFile("src/numbers.ts"), BRANCH_NUMBERS);
  assert.equal(fixture.context.state.get("cap:merge_redos"), "1");
});

test("a commit made after Evaluate passed is refused at the merge", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  writeFileSync(join(fixture.context.worktree, "src/numbers.ts"), `${BRANCH_NUMBERS}// added by an after hook\n`);
  git(fixture.context.git, ["commit", "-q", "-am", "after hook"]);
  await assert.rejects(() => mergePhase(fixture.context, SPEC, fixture.reevaluate), (error: unknown) => error instanceof GiveUpError && error.phase === "merge" && /changed after Evaluate/.test(error.message));
});

test("a commit made by an after-Evaluate hook is refused at the merge", async () => {
  const fixture = setup();
  const commitAfterEvaluate = ({ worktree }: { worktree: string }) => {
    writeFileSync(join(worktree, "src/numbers.ts"), `${BRANCH_NUMBERS}// added by an after hook\n`);
    git({ cwd: worktree, sshCommand: "" }, ["commit", "-q", "-am", "after hook"]);
  };
  const hook = { phase: "evaluate", when: "after", run: commitAfterEvaluate } as const;
  activateExtensions({ ...activeExtensions(), hooks: [{ owner: "test", value: hook }] }, fixture.context.dir);
  assert.equal(await evaluateStep(fixture.context, {} as Elephant), "merge");
  await assert.rejects(() => mergePhase(fixture.context, SPEC, fixture.reevaluate), (error: unknown) => error instanceof GiveUpError && error.phase === "merge" && /changed after Evaluate/.test(error.message));
});

test("main moved between the fetch and the push is a redo", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  let moved = false;
  fixture.onSuite(() => {
    if (moved) return;
    moved = true;
    fixture.pushUpstream({ "docs/other.md": "unrelated\n" });
  });
  await mergePhase(fixture.context, SPEC, fixture.reevaluate);
  assert.equal(fixture.context.state.get("cap:merge_redos"), "1");
  assert.equal(fetchedMainFile(fixture, "docs/other.md"), "unrelated\n");
  assert.equal(fixture.mainFile("src/numbers.ts"), BRANCH_NUMBERS);
});

test("main moved in a file of the diff reruns the reviewers", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  fixture.pushUpstream({ "src/numbers.ts": `${BASE_NUMBERS}// upstream\n` });
  await mergePhase(fixture.context, SPEC, fixture.reevaluate);
  assert.equal(fixture.reviewersStarted(), 2 * REVIEWERS);
  assert.equal(fetchedMainFile(fixture, "src/numbers.ts"), `${BRANCH_NUMBERS}// upstream\n`);
  assert.equal(fixture.implementersStarted(), 0);
});

test("a third move of main gives the run up after two redos", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  let pushes = 0;
  const moveMain = () => fixture.pushUpstream({ [`docs/other-${(pushes += 1)}.md`]: "x\n" });
  moveMain();
  const reevaluate = async (rerun: EvaluateRerun) => {
    await fixture.reevaluate(rerun);
    moveMain();
  };
  await assert.rejects(
    () => mergePhase(fixture.context, SPEC, reevaluate),
    (error: unknown) => error instanceof GiveUpError && error.phase === "merge" && /redo cap is spent/.test(error.message),
  );
  assert.equal(fixture.context.state.get("cap:merge_redos"), "2");
});

const CONFLICTING_UPSTREAM = { "src/numbers.ts": BASE_NUMBERS.replace("// line 1\n", "export const clamp = 2;\n") };
const resolveConflict = (worktree: string) => writeFileSync(join(worktree, "src/numbers.ts"), BRANCH_NUMBERS.replace("clamp = 1", "clamp = 3"));

test("a rebase conflict becomes one implementer task, then the reviewers rerun", async () => {
  const fixture = setup(resolveConflict);
  await fixture.evaluateFirst();
  fixture.pushUpstream(CONFLICTING_UPSTREAM);
  await mergePhase(fixture.context, SPEC, fixture.reevaluate);
  assert.equal(fixture.implementersStarted(), 1);
  assert.equal(fixture.reviewersStarted(), 2 * REVIEWERS);
  const merged = fetchedMainFile(fixture, "src/numbers.ts");
  assert.match(merged, /clamp = 3/);
  assert.doesNotMatch(merged, /<<<<<<<|>>>>>>>/);
});

test("a conflict the implementer leaves unresolved gives the run up after one attempt", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  fixture.pushUpstream(CONFLICTING_UPSTREAM);
  await assert.rejects(
    () => mergePhase(fixture.context, SPEC, fixture.reevaluate),
    (error: unknown) => error instanceof GiveUpError && error.phase === "merge" && /conflict markers remain in src\/numbers.ts/.test(error.message),
  );
  assert.equal(fixture.implementersStarted(), 1);
});

test("a redo cut off before its reevaluation finishes is completed on resume without costing another redo", async () => {
  const fixture = setup();
  await fixture.evaluateFirst();
  fixture.pushUpstream({ "docs/other.md": "unrelated\n" });
  const dies = async () => {
    throw new Error("run process killed");
  };
  await assert.rejects(() => mergePhase(fixture.context, SPEC, dies), /killed/);
  const bases: string[] = [];
  await mergePhase(fixture.context, SPEC, async (rerun) => {
    bases.push(rerun.base);
    await fixture.reevaluate(rerun);
  });
  assert.equal(bases.length, 1);
  assert.equal(fixture.context.state.get("cap:merge_redos"), "1");
  assert.equal(readFileSync(join(fixture.context.worktree, "docs/other.md"), "utf8"), "unrelated\n");
});
