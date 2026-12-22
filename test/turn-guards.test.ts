import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { assertWithinBudget, assertWithinDeadline, spendLimitUsd } from "../src/budget.ts";
import { RunClock } from "../src/clock.ts";
import { recordTurn } from "../src/context.ts";
import { GiveUpError, ParkedError } from "../src/errors.ts";
import type { TurnResult } from "../src/harness/harness.ts";
import { MAX_CONSECUTIVE_USAGE_PARKS, MS_PER_HOUR, MS_PER_MINUTE, RUN_DEADLINE_MS } from "../src/limits.ts";
import { RunState } from "../src/run-state.ts";
import { cleanUp, okTurn, runFixture } from "./support/run-fixture.ts";

const PIN = { harness: "pi", provider: "anthropic", model: "m", effort: "low" } as const;
const BUDGET_USD = 10;
const RESERVE_FRACTION = 0.1;
const PARKED_FOR_MS = 24 * MS_PER_HOUR;
const PAST_DEADLINE_MS = 2 * MS_PER_MINUTE;

afterEach(cleanUp);

const failed = (detail = "exit 1"): TurnResult => ({ ...okTurn("", "failed"), detail });
const record = (context: ReturnType<typeof runFixture>["context"], turn: TurnResult, phase: "implement" | "plan" | "memory" = "implement", role = "implementer") =>
  recordTurn(context, { phase, role, pin: PIN }, turn);

function withBudget(budget: number) {
  const fixture = runFixture({}, `tracker_project: EGF\ntest_command: t\nsandbox_image: i\ntest_globs: ["t/**"]\nrun_budget_usd: ${budget}\n`);
  return fixture.context;
}

test("the reserve keeps 10% of the budget from every phase but the memory update", () => {
  assert.equal(spendLimitUsd(BUDGET_USD, false), BUDGET_USD * (1 - RESERVE_FRACTION));
  assert.equal(spendLimitUsd(BUDGET_USD, true), BUDGET_USD);
  const { context } = runFixture();
  context.db.recordStep({ runId: "run-1", phase: "plan", role: "elephant", status: "ok", costUsd: 9.5 });
  assert.throws(() => assertWithinBudget(context.db, "run-1", BUDGET_USD, "plan"), (error: unknown) => error instanceof GiveUpError && error.phase === "plan");
  assert.doesNotThrow(() => assertWithinBudget(context.db, "run-1", BUDGET_USD, "memory"));
});

test("a turn that crosses the budget gives the run up once its cost is recorded", () => {
  const context = withBudget(1);
  const expensive = { ...okTurn(), costUsd: 0.95 };
  assert.throws(() => record(context, expensive), (error: unknown) => error instanceof GiveUpError && error.phase === "implement" && /budget/.test(error.message));
  assert.equal(context.db.runCostUsd("run-1"), 0.95);
});

test("Jev's priced tokens count toward the budget", () => {
  const { context } = runFixture();
  context.db.recordStep({ runId: "run-1", phase: "plan", role: "jev", status: "ok", costUsd: 9.5 });
  assert.throws(() => assertWithinBudget(context.db, "run-1", BUDGET_USD, "plan"), GiveUpError);
});

test("the deadline counts active time only: a restart skips the time the run was parked", () => {
  const { context } = runFixture();
  let now = 0;
  const clock = new RunClock(new RunState(context.db, "run-1"), () => now);
  clock.restart();
  now += RUN_DEADLINE_MS - MS_PER_MINUTE;
  assert.doesNotThrow(() => assertWithinDeadline(context.db, "run-1", "plan", () => now));
  now += PARKED_FOR_MS;
  clock.restart();
  assert.doesNotThrow(() => assertWithinDeadline(context.db, "run-1", "plan", () => now));
  now += PAST_DEADLINE_MS;
  assert.throws(() => assertWithinDeadline(context.db, "run-1", "evaluate", () => now), (error: unknown) => error instanceof GiveUpError && error.phase === "evaluate" && /deadline/.test(error.message));
});

test("the memory update runs past the deadline, as it runs past the budget reserve", () => {
  const { context } = runFixture();
  let now = 0;
  new RunClock(new RunState(context.db, "run-1"), () => now).restart();
  now += RUN_DEADLINE_MS + PAST_DEADLINE_MS;
  assert.doesNotThrow(() => assertWithinDeadline(context.db, "run-1", "memory", () => now));
  assert.throws(() => assertWithinDeadline(context.db, "run-1", "evaluate", () => now), GiveUpError);
});

test("two harness crashes in a row on one phase give the run up", () => {
  const { context } = runFixture();
  record(context, failed());
  assert.throws(() => record(context, failed("exit 2")), (error: unknown) => error instanceof GiveUpError && error.phase === "implement" && /2 turns in a row.*exit 2/.test(error.message));
});

test("a good turn or a timeout between two crashes breaks the streak, and another phase starts a new one", () => {
  const { context } = runFixture();
  record(context, failed());
  record(context, okTurn());
  record(context, failed());
  record(context, okTurn("", "killed"));
  record(context, failed());
  record(context, failed(), "plan");
});

test("usage-limit errors with no good turn between them park only up to the cap, then give the run up", () => {
  const { context } = runFixture();
  const usageLimited = () => record(context, failed("429 rate limit"));
  for (let park = 1; park <= MAX_CONSECUTIVE_USAGE_PARKS; park += 1) assert.throws(usageLimited, ParkedError);
  assert.throws(usageLimited, (error: unknown) => error instanceof GiveUpError && /usage-limit error/.test(error.message));
});

test("a turn that is not a usage-limit error resets the count of consecutive parks", () => {
  const { context } = runFixture();
  const usageLimited = () => record(context, failed("429 rate limit"));
  for (let park = 1; park <= MAX_CONSECUTIVE_USAGE_PARKS; park += 1) assert.throws(usageLimited, ParkedError);
  record(context, okTurn());
  assert.throws(usageLimited, ParkedError);
});

test("a usage-limit error parks the run instead of counting as a crash, and flags the elephant's turn for discard", () => {
  const { context } = runFixture();
  assert.throws(
    () => record(context, failed("Claude usage limit reached"), "plan", "elephant"),
    (error: unknown) => error instanceof ParkedError && error.phase === "plan",
  );
  assert.equal(context.state.elephantTurnOpen(), true);
  assert.doesNotThrow(() => record(context, failed("exit 1")));
});
