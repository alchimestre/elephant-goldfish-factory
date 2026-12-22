import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { RunCaps } from "../src/caps.ts";
import type { Spec } from "../src/context.ts";
import { buildReport } from "../src/evaluate-report.ts";
import { GiveUpError } from "../src/errors.ts";
import { git, headSha } from "../src/git.ts";
import { readTaskList, TASK_LIST_FILE } from "../src/phases/plan.ts";
import { baseCommit, routeBlockedEvaluate, routeNote } from "../src/reroute.ts";
import type { Task } from "../src/tasks.ts";
import { cleanUp, fakeElephant, runFixture, SPEC_PATH, SPEC_TEXT, stubJev } from "./support/run-fixture.ts";

const SPEC: Spec = { path: SPEC_PATH, acceptanceIds: new Set(["AC-1"]) };
const TASK: Task = { title: "Add clamp", files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
const REWORK_TASK = { title: "Bound the upper end", files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
const REWORK_REPLY = `\`\`\`json\n${JSON.stringify({ diff_estimate_lines: 5, tasks: [REWORK_TASK] })}\n\`\`\``;
const BLOCKED = buildReport([{ name: "files only in the task list", problems: ["src/other.ts"] }], []);

afterEach(cleanUp);

function setup() {
  const fixture = runFixture();
  writeFileSync(join(fixture.root, TASK_LIST_FILE), JSON.stringify({ diff_estimate_lines: 10, tasks: [TASK] }));
  fixture.context.state.completeStep("evaluate");
  fixture.context.state.completeTask(0);
  return { ...fixture, elephant: fakeElephant(() => REWORK_REPLY) };
}

test("rework appends the elephant's tasks, spends a rework round and resumes at Implement after the finished task", async () => {
  const { context, elephant } = setup();
  stubJev(["rework"]);
  assert.equal(await routeBlockedEvaluate(context, elephant, SPEC, BLOCKED), "implement");
  assert.deepEqual(readTaskList(context.dir).map((task) => task.title), ["Add clamp", "Bound the upper end"]);
  assert.match(elephant.sent[0]!, /src\/other\.ts/);
  assert.equal(new RunCaps(context.state).used("rework_rounds"), 1);
  assert.equal(context.state.completedStep(), "plan");
  assert.equal(context.state.tasksDone(), 1);
});

test("a re-plan returns the branch to the spec commit and starts the task list over", async () => {
  const { context, elephant, specSha } = setup();
  writeFileSync(join(context.worktree, "later.txt"), "work\n");
  stubJev(["re_plan"]);
  assert.equal(await routeBlockedEvaluate(context, elephant, SPEC, BLOCKED), "plan");
  assert.equal(headSha(context.git), specSha);
  assert.equal(new RunCaps(context.state).used("re_plans"), 1);
  assert.equal(context.state.completedStep(), "align");
  assert.equal(context.state.tasksDone(), 0);
  assert.equal(context.state.taskBase(0), undefined);
  assert.match(routeNote(context), /write a new task list[\s\S]*src\/other\.ts/);
});

test("a re-align returns the branch to main and hands the elephant the earlier spec", async () => {
  const { context, elephant, baseSha } = setup();
  stubJev(["re_align"]);
  assert.equal(await routeBlockedEvaluate(context, elephant, SPEC, BLOCKED), "align");
  assert.equal(headSha(context.git), baseSha);
  assert.equal(new RunCaps(context.state).used("re_aligns"), 1);
  assert.equal(context.state.completedStep(), "baseline");
  assert.match(routeNote(context), new RegExp(`The earlier spec:\\n${SPEC_TEXT.trim()}`));
});

test("a re-align withdraws the approval of the spec it replaces, so the new spec parks for review again", async () => {
  const { context, elephant } = setup();
  context.state.approveSpec();
  stubJev(["re_align"]);
  await routeBlockedEvaluate(context, elephant, SPEC, BLOCKED);
  assert.equal(context.state.specApproved(), false);
});

test("the base is where the branch meets the main Evaluate synced with, even when a conflict merge left the spec commit on the old main", () => {
  const { context, baseSha, specSha } = setup();
  assert.equal(baseCommit(context), baseSha);
  git(context.git, ["checkout", "-q", "--detach", baseSha]);
  writeFileSync(join(context.worktree, "main-only.txt"), "main moved\n");
  git(context.git, ["add", "-A"]);
  git(context.git, ["commit", "-q", "-m", "main moved"]);
  const newMain = headSha(context.git);
  const tree = git(context.git, ["rev-parse", `${specSha}^{tree}`]).trim();
  const merged = git(context.git, ["commit-tree", tree, "-p", specSha, "-p", newMain, "-m", "Merge main"]).trim();
  git(context.git, ["reset", "-q", "--hard", merged]);
  context.state.recordEvaluateBase(newMain);
  assert.equal(baseCommit(context), newMain);
});

test("with every route's cap spent only give-up is left, taken without asking Jev", async () => {
  const { context, elephant } = setup();
  const caps = new RunCaps(context.state);
  caps.take("re_aligns");
  caps.take("re_plans");
  caps.take("rework_rounds");
  caps.take("rework_rounds");
  const jev = stubJev(["rework"]);
  await assert.rejects(
    routeBlockedEvaluate(context, elephant, SPEC, BLOCKED),
    (error: unknown) => error instanceof GiveUpError && error.phase === "evaluate" && /src\/other\.ts/.test(error.message),
  );
  assert.equal(jev.asked(), 0);
});

test("a spent rework cap drops rework from the options Jev is asked about", async () => {
  const { context, elephant } = setup();
  const caps = new RunCaps(context.state);
  caps.take("rework_rounds");
  caps.take("rework_rounds");
  const jev = stubJev(["re_plan"]);
  assert.equal(await routeBlockedEvaluate(context, elephant, SPEC, BLOCKED), "plan");
  assert.equal(jev.asked(), 1);
  const options = Object.keys(JSON.parse(jev.bodies[0]!).questions.decision.criteria);
  assert.deepEqual(options, ["give_up", "re_align", "re_plan"]);
});
