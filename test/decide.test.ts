import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { Elephant, RunContext } from "../src/context.ts";
import { capState, decide, parseChoice } from "../src/decide.ts";
import { DECISION_POINTS } from "../src/decision-points.ts";
import { FactoryDb } from "../src/db.ts";
import { GiveUpError } from "../src/errors.ts";
import { DECISION_STATE_MAX_TOKENS, ESTIMATED_CHARS_PER_TOKEN } from "../src/limits.ts";

const MAX_STATE_CHARS = DECISION_STATE_MAX_TOKENS * ESTIMATED_CHARS_PER_TOKEN;
const CONFIDENT = 0.9;
const BELOW_FLOOR = 0.5;
const INPUT_TOKENS = 1000;
const HTTP_UNAVAILABLE = 503;

let dbFile: string;
let db: FactoryDb;
let elephantPrompts: string[];

function fakeContext(): RunContext {
  return {
    id: "run-1",
    db,
    env: { jevApiKey: "test-key" },
    models: { elephant: { harness: "hermes", provider: "anthropic", model: "m", effort: "high" } },
    config: { run_budget_usd: 10 },
  } as unknown as RunContext;
}

function fakeElephant(reply: string): Elephant {
  return {
    send: async (prompt: string) => {
      elephantPrompts.push(prompt);
      return { status: "ok", summary: reply, costUsd: 0.01, inputTokens: 1, outputTokens: 1, durationMs: 1 };
    },
  } as unknown as Elephant;
}

function jevReply(choice: string, confidence: number): Response {
  const body = { answers: { decision: { choice, confidence, probabilities: { [choice]: 0.9 } } }, usage: { input_tokens: INPUT_TOKENS, output_tokens: 5 } };
  return new Response(JSON.stringify(body));
}

function stubFetch(respond: () => Response | Promise<Response>) {
  return mock.method(globalThis, "fetch", async () => respond());
}

function storedDecisions(): Record<string, unknown>[] {
  return new DatabaseSync(dbFile).prepare("SELECT * FROM decisions").all() as Record<string, unknown>[];
}

beforeEach(() => {
  dbFile = join(mkdtempSync(join(tmpdir(), "decide-")), "factory.sqlite");
  db = new FactoryDb(dbFile);
  db.createRun({ id: "run-1", repoUrl: "u", requestKey: "k", requestTitle: "t" });
  elephantPrompts = [];
});

afterEach(() => {
  mock.restoreAll();
  db.close();
});

test("a single remaining option is taken without asking Jev or the elephant", async () => {
  const fetchStub = stubFetch(() => jevReply("continue", CONFIDENT));
  const decision = await decide(fakeContext(), fakeElephant("CHOICE: continue"), { point: "task_failure", phase: "implement", state: "s", options: ["continue"] });
  assert.deepEqual(decision, { choice: "continue", source: "only_option" });
  assert.equal(fetchStub.mock.callCount(), 0);
  assert.equal(elephantPrompts.length, 0);
  assert.equal(storedDecisions()[0]!.source, "only_option");
});

test("no option left gives the run up", async () => {
  await assert.rejects(
    decide(fakeContext(), fakeElephant(""), { point: "non_merge_route", phase: "merge", state: "s", options: [] }),
    (error: unknown) => error instanceof GiveUpError && error.phase === "merge",
  );
});

test("a confident Jev answer is taken, priced into the run, and sent with only the offered options in spec order", async () => {
  const fetchStub = stubFetch(() => jevReply("rework", CONFIDENT));
  const decision = await decide(fakeContext(), fakeElephant("CHOICE: give_up"), {
    point: "non_merge_route", phase: "merge", state: "report", options: ["rework", "give_up", "re_plan"],
  });
  assert.deepEqual(decision, { choice: "rework", source: "jev" });
  assert.equal(elephantPrompts.length, 0);
  const sent = JSON.parse(fetchStub.mock.calls[0]!.arguments[1]!.body as string);
  assert.deepEqual(Object.keys(sent.questions.decision.criteria), ["give_up", "re_plan", "rework"]);
  assert.ok(db.runCostUsd("run-1") > 0);
});

test("a Jev confidence below the floor sends the same question to the elephant and records both answers", async () => {
  stubFetch(() => jevReply("blocking", BELOW_FLOOR));
  const decision = await decide(fakeContext(), fakeElephant("CHOICE: nit"), { point: "plan_finding", phase: "plan", state: "finding" });
  assert.deepEqual(decision, { choice: "nit", source: "elephant" });
  assert.match(elephantPrompts[0]!, /blocking: .*\n- nit: /);
  const [row] = storedDecisions();
  assert.equal(row!.jev_choice, "blocking");
  assert.equal(row!.jev_confidence, BELOW_FLOOR);
  assert.equal(row!.elephant_choice, "nit");
  assert.equal(row!.fallback, 1);
});

test("an unreachable or failing Jev falls back to the elephant", async () => {
  stubFetch(() => {
    throw new TypeError("fetch failed");
  });
  const first = await decide(fakeContext(), fakeElephant("CHOICE: proceed"), { point: "align_go", phase: "align", state: "spec" });
  mock.restoreAll();
  stubFetch(() => new Response("down", { status: HTTP_UNAVAILABLE }));
  const second = await decide(fakeContext(), fakeElephant("CHOICE: give_up_with_questions"), { point: "align_go", phase: "align", state: "spec" });
  assert.deepEqual([first.source, second.source], ["elephant", "elephant"]);
  const [firstRow, secondRow] = storedDecisions();
  assert.match(String(firstRow!.jev_error), /unreachable/);
  assert.match(String(secondRow!.jev_error), /HTTP 503/);
  assert.equal(secondRow!.jev_choice, null);
});

test("an elephant reply naming no option is asked again once, then gives the run up", async () => {
  stubFetch(() => new Response("down", { status: HTTP_UNAVAILABLE }));
  await assert.rejects(
    decide(fakeContext(), fakeElephant("I think it is fine"), { point: "plan_finding", phase: "plan", state: "f" }),
    (error: unknown) => error instanceof GiveUpError && error.phase === "plan",
  );
  assert.equal(elephantPrompts.length, 2);
});

test("a state over the input cap is cut in the middle and sent within the cap", async () => {
  const state = `HEAD${"x".repeat(MAX_STATE_CHARS * 2)}TAIL`;
  const capped = capState(state);
  assert.ok(capped.length <= MAX_STATE_CHARS);
  assert.ok(capped.startsWith("HEAD") && capped.endsWith("TAIL"));
  assert.equal(capState("short"), "short");
  const fetchStub = stubFetch(() => jevReply("proceed", CONFIDENT));
  await decide(fakeContext(), fakeElephant(""), { point: "align_go", phase: "align", state });
  const sent = JSON.parse(fetchStub.mock.calls[0]!.arguments[1]!.body as string);
  assert.ok(sent.state.length <= MAX_STATE_CHARS);
});

test("parseChoice takes the last CHOICE line and only a listed option", () => {
  assert.equal(parseChoice("thinking\nCHOICE: `nit`\n", ["blocking", "nit"]), "nit");
  assert.equal(parseChoice("CHOICE: blocking\nCHOICE: nit", ["blocking", "nit"]), "nit");
  assert.equal(parseChoice("CHOICE: maybe", ["blocking", "nit"]), undefined);
});

test("every decision point offers 2 to 4 options and no description names another option", () => {
  for (const [point, { criteria }] of Object.entries(DECISION_POINTS)) {
    const names = Object.keys(criteria);
    assert.ok(names.length >= 2 && names.length <= 4, point);
    for (const [option, description] of Object.entries(criteria)) {
      const others = names.filter((name) => name !== option);
      assert.ok(others.every((other) => !description.includes(other)), `${point}.${option}`);
    }
  }
});
