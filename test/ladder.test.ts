import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { RunCaps } from "../src/caps.ts";
import { GiveUpError } from "../src/errors.ts";
import { headSha } from "../src/git.ts";
import { implementPhase } from "../src/phases/implement.ts";
import type { Spec } from "../src/context.ts";
import type { Task } from "../src/tasks.ts";
import { activateSandbox, cleanUp, fakeElephant, fakeHarness, okTurn, runFixture, sandbox, SPEC_PATH, stubJev } from "./support/run-fixture.ts";

const TASK: Task = { title: "Add clamp", files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
const SPEC: Spec = { path: SPEC_PATH, acceptanceIds: new Set(["AC-1"]) };
const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const ESCALATION_ATTEMPT = 3;

afterEach(cleanUp);

function writingHarness(statusOf: (attempt: number) => "ok" | "killed" = () => "ok") {
  return fakeHarness(({ worktree }, attempt) => {
    mkdirSync(join(worktree, "src"), { recursive: true });
    mkdirSync(join(worktree, "test"), { recursive: true });
    writeFileSync(join(worktree, "src/numbers.ts"), `export const clamp = ${attempt};\n`);
    writeFileSync(join(worktree, "test/numbers.test.ts"), "// AC-1\n");
    return okTurn("wrote it", statusOf(attempt));
  });
}

function setup(suiteResults: boolean[], statusOf?: (attempt: number) => "ok" | "killed") {
  const implementer = writingHarness(statusOf);
  const fixture = runFixture({ harnesses: { implementer } as never });
  activateSandbox(sandbox({}, suiteResults));
  return { ...fixture, implementer, elephant: fakeElephant(() => "CHOICE: re_align") };
}

test("attempts climb implementer, implementer, escalation on Sonnet, and the third passes", async () => {
  const { context, implementer, elephant, specSha } = setup([false, false, true]);
  stubJev(["continue"]);
  const rerouted = await implementPhase(context, elephant, SPEC, TASK, 0);
  assert.equal(rerouted, undefined);
  assert.deepEqual(implementer.models, [HAIKU, HAIKU, SONNET]);
  assert.notEqual(headSha(context.git), specSha);
});

test("an implementer timeout is a failed attempt that climbs the ladder", async () => {
  const { context, implementer, elephant } = setup([true, true], (attempt) => (attempt === 1 ? "killed" : "ok"));
  stubJev(["continue"]);
  assert.equal(await implementPhase(context, elephant, SPEC, TASK, 0), undefined);
  assert.deepEqual(implementer.models, [HAIKU, HAIKU]);
});

test("Jev may skip forward: a re-plan after the first failure ends the task's attempts", async () => {
  const { context, implementer, elephant } = setup([false]);
  stubJev(["re_plan"]);
  const rerouted = await implementPhase(context, elephant, SPEC, TASK, 0);
  assert.equal(rerouted?.route, "re_plan");
  assert.match(rerouted!.reason, /suite red/);
  assert.equal(implementer.models.length, 1);
});

test("after the escalation fails the task goes back to Plan or Align, never to another attempt", async () => {
  const { context, implementer, elephant } = setup([false, false, false]);
  stubJev(["continue", "continue", "re_align"]);
  const rerouted = await implementPhase(context, elephant, SPEC, TASK, 0);
  assert.equal(rerouted?.route, "re_align");
  assert.deepEqual(implementer.models, [HAIKU, HAIKU, SONNET]);
});

test("a spent re-plan cap leaves one route, which is taken without asking Jev", async () => {
  const { context, elephant } = setup([false, false, false]);
  new RunCaps(context.state).take("re_plans");
  const jev = stubJev(["continue"]);
  const rerouted = await implementPhase(context, elephant, SPEC, TASK, 0);
  assert.equal(rerouted?.route, "re_align");
  assert.equal(jev.asked(), 2);
});

test("with the re-plan and re-align caps spent, a failed escalation gives the run up", async () => {
  const { context, elephant } = setup([false, false, false]);
  const caps = new RunCaps(context.state);
  caps.take("re_plans");
  caps.take("re_aligns");
  stubJev(["continue"]);
  await assert.rejects(
    implementPhase(context, elephant, SPEC, TASK, 0),
    (error: unknown) => error instanceof GiveUpError && error.phase === "implement" && /no re-plan or re-align is left/.test(error.message) && /suite red/.test(error.message),
  );
});

test("a resumed task starts at the rung its dead process had reached", async () => {
  const { context, implementer, elephant } = setup([true]);
  context.state.startTask(0, headSha(context.git));
  context.state.startAttempt(ESCALATION_ATTEMPT);
  stubJev(["continue"]);
  assert.equal(await implementPhase(context, elephant, SPEC, TASK, 0), undefined);
  assert.deepEqual(implementer.models, [SONNET]);
});
