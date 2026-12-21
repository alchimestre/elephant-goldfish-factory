import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { RunContext, Spec } from "../src/context.ts";
import { git, headSha } from "../src/git.ts";
import { implementPhase } from "../src/phases/implement.ts";
import { enter } from "../src/run.ts";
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
