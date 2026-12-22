import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { deflateSync } from "node:zlib";
import type { RunContext, Spec } from "../src/context.ts";
import { GiveUpError } from "../src/errors.ts";
import { git, headSha, type GitContext } from "../src/git.ts";
import { implementPhase } from "../src/phases/implement.ts";
import { PINNED_DIR } from "../src/paths.ts";
import { enter, pinFactoryFiles } from "../src/run.ts";
import type { Task } from "../src/tasks.ts";
import { RunCanceledError } from "../src/tracker/reporter.ts";
import { cleanUp, fakeElephant, runFixture, SPEC_PATH } from "./support/run-fixture.ts";

afterEach(cleanUp);

test("a canceled run does not enter its next phase", () => {
  const phases: string[] = [];
  const context = {
    db: { updateRun: (_id: string, columns: { phase?: string }) => phases.push(columns.phase ?? "") },
    reporter: {
      assertNotCanceled() {
        throw new RunCanceledError();
      },
      phase: (phase: string) => phases.push(phase),
    },
  } as unknown as RunContext;
  assert.throws(() => enter(context, "plan"), RunCanceledError);
  assert.deepEqual(phases, []);
});

const TASK: Task = { title: "Add clamp", files: ["src/numbers.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
const SPEC: Spec = { path: SPEC_PATH, acceptanceIds: new Set(["AC-1"]) };
const SESSION_STARTED = "the implementer session started";

function implementerThatStops(): RunContext["harnesses"] {
  const harness = {
    start: () => {
      throw new Error(SESSION_STARTED);
    },
  };
  return { implementer: harness } as unknown as RunContext["harnesses"];
}

function commitFile(context: RunContext, name: string): string {
  writeFileSync(join(context.worktree, name), name);
  git(context.git, ["add", name]);
  git(context.git, ["commit", "-q", "-m", name]);
  return headSha(context.git);
}

test("a resumed task is skipped only when the branch is at the commit it ended at", async () => {
  const { context } = runFixture();
  context.harnesses = implementerThatStops();
  const base = headSha(context.git);
  context.state.startTask(0, base);
  const done = commitFile(context, "done.ts");
  context.state.recordTaskDone(0, done);
  assert.equal(await implementPhase(context, fakeElephant(() => ""), SPEC, TASK, 0), undefined);
});

test("a commit a session made before the process died does not count as a finished task: the task restarts from its base", async () => {
  const { context } = runFixture();
  context.harnesses = implementerThatStops();
  const base = headSha(context.git);
  context.state.startTask(0, base);
  commitFile(context, "partial.ts");
  await assert.rejects(implementPhase(context, fakeElephant(() => ""), SPEC, TASK, 0), new RegExp(SESSION_STARTED));
  assert.equal(headSha(context.git), base);
});

const FACTORY_CONFIG_PATH = ".factory/config.yaml";
const GIT_OBJECT_PREFIX_CHARS = 2;

// A repository whose commit holds the factory config, as the run's baseline clone does.
function baselineClone(runDir: string): { clone: GitContext; base: Parameters<typeof pinFactoryFiles>[0]; configBlob: string } {
  const clone: GitContext = { cwd: join(runDir, "worktree"), sshCommand: "" };
  mkdirSync(join(clone.cwd, ".factory"), { recursive: true });
  git(clone, ["init", "-q", "-b", "main"]);
  writeFileSync(join(clone.cwd, FACTORY_CONFIG_PATH), "tracker_project: EGF\n");
  git(clone, ["add", "-A"]);
  git(clone, ["commit", "-q", "-m", "seed"]);
  const sha = headSha(clone);
  const base = { dir: runDir, state: { mainSha: () => sha } } as unknown as Parameters<typeof pinFactoryFiles>[0];
  return { clone, base, configBlob: git(clone, ["rev-parse", `${sha}:${FACTORY_CONFIG_PATH}`]).trim() };
}

function forgeLooseObject(clone: GitContext, blob: string, text: string): void {
  const objectFile = join(clone.cwd, ".git", "objects", blob.slice(0, GIT_OBJECT_PREFIX_CHARS), blob.slice(GIT_OBJECT_PREFIX_CHARS));
  rmSync(objectFile, { force: true });
  writeFileSync(objectFile, deflateSync(`blob ${Buffer.byteLength(text)}\0${text}`));
}

test("a resume reuses the factory files pinned at baseline, even when the worktree's .git now holds a forged config object", () => {
  const runDir = mkdtempSync(join(tmpdir(), "egf-pin-test-"));
  try {
    const { clone, base, configBlob } = baselineClone(runDir);
    const pinned = pinFactoryFiles(base, clone, "baseline");
    const pinnedConfig = join(pinned, FACTORY_CONFIG_PATH);
    assert.equal(readFileSync(pinnedConfig, "utf8"), "tracker_project: EGF\n");
    forgeLooseObject(clone, configBlob, "tracker_project: EVIL\n");
    assert.equal(git(clone, ["cat-file", "blob", configBlob]), "tracker_project: EVIL\n");
    assert.equal(pinFactoryFiles(base, clone, "implement"), pinned);
    assert.equal(readFileSync(pinnedConfig, "utf8"), "tracker_project: EGF\n");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("a resume past baseline with no pinned files gives the run up instead of exporting them again", () => {
  const runDir = mkdtempSync(join(tmpdir(), "egf-pin-test-"));
  try {
    const { clone, base } = baselineClone(runDir);
    assert.throws(() => pinFactoryFiles(base, clone, "plan"), GiveUpError);
    assert.equal(existsSync(join(runDir, PINNED_DIR)), false);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
