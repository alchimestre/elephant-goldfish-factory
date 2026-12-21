import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { parseFactoryConfig } from "../src/config.ts";
import type { Elephant, RunContext, Spec } from "../src/context.ts";
import { FactoryDb } from "../src/db.ts";
import { GiveUpError } from "../src/errors.ts";
import { git, type GitContext } from "../src/git.ts";
import type { Harness, TurnResult } from "../src/harness/harness.ts";
import { loadModels } from "../src/models.ts";
import { planPhase, readTaskList, TASK_LIST_FILE } from "../src/phases/plan.ts";

const SPEC: Spec = { path: "docs/specs/EGF-1-clamp.md", acceptanceIds: new Set(["AC-1"]) };
const DIFF_CAP = 100;
const CONFIDENT = 0.9;
const CONFIG_TEXT = `
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
diff_cap_lines: ${DIFF_CAP}
`;
const BLOCKER = "BLOCKER";
const NIT = "NIT";

let root: string;
let db: FactoryDb;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "egf-plan-test-"));
});

afterEach(() => {
  mock.restoreAll();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const turn = (summary: string): TurnResult => ({ status: "ok", summary, costUsd: 0.01, inputTokens: 1, outputTokens: 1, durationMs: 1 });
const fenced = (value: object) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

function taskList(title: string, estimate = 10): string {
  const task = { title, files: ["src/numbers.ts", "test/numbers.test.ts"], acceptance: ["AC-1"], tests: ["test/numbers.test.ts"] };
  return fenced({ diff_estimate_lines: estimate, tasks: [task] });
}

function findings(...texts: string[]): string {
  return fenced({ findings: texts.map((finding) => ({ task: 1, finding })) });
}

function fakeSessions(replies: string[]): { sent: string[] } & Harness & Elephant {
  const sent: string[] = [];
  const send = async (prompt: string) => {
    sent.push(prompt);
    return turn(replies[sent.length - 1]!);
  };
  return { sent, send, kill: async () => {}, close: async () => {}, start: () => ({ send, kill: async () => {}, close: async () => {} }) };
}

function stubJev(): void {
  mock.method(globalThis, "fetch", async (_url: string, init: { body: string }) => {
    const choice = init.body.includes(BLOCKER) ? "blocking" : "nit";
    const answers = { decision: { choice, confidence: CONFIDENT, probabilities: { [choice]: CONFIDENT } } };
    return new Response(JSON.stringify({ answers, usage: { input_tokens: 1, output_tokens: 1 } }));
  });
}

function setup(elephantReplies: string[], reviewerReplies: string[]) {
  const worktree = join(root, "worktree");
  const origin: GitContext = { cwd: worktree, sshCommand: "" };
  mkdirSync(join(worktree, "docs"), { recursive: true });
  git(origin, ["init", "-q", "-b", "main"]);
  writeFileSync(join(worktree, "docs", "spec.md"), "AC-1\n");
  git(origin, ["add", "-A"]);
  git(origin, ["commit", "-q", "-m", "base"]);
  db = new FactoryDb(join(root, "factory.sqlite"));
  db.createRun({ id: "run-1", repoUrl: "u", requestKey: "EGF-1", requestTitle: "Add clamp" });
  const elephant = fakeSessions(elephantReplies);
  const reviewer = fakeSessions(reviewerReplies);
  const context = {
    id: "run-1",
    dir: root,
    worktree,
    git: origin,
    db,
    models: loadModels(),
    env: { anthropicToken: "unused", jevApiKey: "test-key" },
    config: parseFactoryConfig(CONFIG_TEXT),
    harnesses: { planReviewer: reviewer },
  } as unknown as RunContext;
  stubJev();
  return { context, elephant, reviewer };
}

const reviewsRun = (reviewer: { sent: string[] }) => reviewer.sent.length;

test("a plan with no findings passes after one review", async () => {
  const { context, elephant, reviewer } = setup([taskList("Add clamp")], [findings()]);
  const tasks = await planPhase(context, elephant, SPEC);
  assert.equal(tasks[0]!.title, "Add clamp");
  assert.equal(reviewsRun(reviewer), 1);
  assert.equal(elephant.sent.length, 1);
});

test("a nit alone is not fixed", async () => {
  const { context, elephant, reviewer } = setup([taskList("Add clamp")], [findings(`${NIT}: rename the title`)]);
  await planPhase(context, elephant, SPEC);
  assert.equal(reviewsRun(reviewer), 1);
  assert.equal(elephant.sent.length, 1);
});

test("a blocking finding is fixed by the elephant and the fixed list is reviewed again", async () => {
  const { context, elephant, reviewer } = setup([taskList("Add clamp"), taskList("Add clamp with bounds")], [findings(`${BLOCKER}: bounds untested`), findings()]);
  const tasks = await planPhase(context, elephant, SPEC);
  assert.equal(tasks[0]!.title, "Add clamp with bounds");
  assert.equal(reviewsRun(reviewer), 2);
  assert.match(elephant.sent[1]!, /task 1 \(Add clamp\): BLOCKER: bounds untested/);
  assert.match(readFileSync(join(root, TASK_LIST_FILE), "utf8"), /"diff_estimate_lines"/);
  assert.equal(readTaskList(root)[0]!.title, "Add clamp with bounds");
});

test("a blocking finding that survives the second review gives the run up", async () => {
  const { context, elephant, reviewer } = setup(
    [taskList("Add clamp"), taskList("Add clamp again")],
    [findings(`${BLOCKER}: first`), findings(`${BLOCKER}: still there`)],
  );
  await assert.rejects(planPhase(context, elephant, SPEC), (error) => error instanceof GiveUpError && error.phase === "plan" && /still there/.test(error.message));
  assert.equal(reviewsRun(reviewer), 2);
  assert.equal(elephant.sent.length, 2);
});

test("an estimate over the diff cap gives up before any review", async () => {
  const { context, elephant, reviewer } = setup([taskList("Add clamp", DIFF_CAP + 1)], [findings()]);
  await assert.rejects(planPhase(context, elephant, SPEC), (error) => error instanceof GiveUpError && /over the cap of 100; split the request/.test(error.message));
  assert.equal(reviewsRun(reviewer), 0);
});
