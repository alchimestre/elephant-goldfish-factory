import assert from "node:assert/strict";
import { test } from "node:test";
import { benchConfigurations } from "../src/bench/candidates.ts";
import type { RunRecord } from "../src/bench/records.ts";
import { codeReviewWinner, implementerWinner, planReviewWinner, renderResults, summarize, type ConfigurationSummary } from "../src/bench/scoring.ts";

const SHARE = 1;
const configurations = benchConfigurations();

function implementRuns(candidate: string, passed: number, total: number, costPerRun: number): RunRecord[] {
  return Array.from({ length: total }, (_, index) => ({
    config: `implementer/${candidate}`, task: `impl-${index}`, kind: "implement" as const, rep: 1, costUsd: costPerRun, capped: false, passed: index < passed,
  }));
}

function reviewRuns(candidate: string, kind: "plan-review" | "code-review", shape: { caught: number; defects: number; cleanRaised: number; clean: number; costPerRun: number }): RunRecord[] {
  const defective = Array.from({ length: shape.defects }, (_, index) => ({
    config: `reviewer/${candidate}`, task: `${kind}-d${index}`, kind, rep: 1, costUsd: shape.costPerRun, capped: false, defects: 1, caught: index < shape.caught ? 1 : 0, raised: true,
  }));
  const clean = Array.from({ length: shape.clean }, (_, index) => ({
    config: `reviewer/${candidate}`, task: `${kind}-c${index}`, kind, rep: 1, costUsd: shape.costPerRun, capped: false, defects: 0, caught: 0, raised: index < shape.cleanRaised,
  }));
  return [...defective, ...clean];
}

function summaries(records: RunRecord[], expected = 10, shareUsd = SHARE): ConfigurationSummary[] {
  const expectedRuns = Object.fromEntries(configurations.map((configuration) => [configuration.key, expected]));
  return summarize(records, configurations, { expectedRuns, shareUsd });
}

const implementers = (all: ConfigurationSummary[]) => all.filter((summary) => summary.family === "implementer");
const reviewers = (all: ConfigurationSummary[]) => all.filter((summary) => summary.family === "reviewer");

test("implementer winner is the cheapest per passed task within 10 points of the reference", () => {
  const records = [
    ...implementRuns("sonnet-5-5-low", 9, 10, 0.1),
    ...implementRuns("haiku-5-5-low", 7, 10, 0.01),
    ...implementRuns("haiku-5-5-medium", 8, 10, 0.02),
    ...implementRuns("haiku-5-5-high", 9, 10, 0.05),
  ];
  const verdict = implementerWinner(implementers(summaries(records)));
  assert.equal(verdict.winner, "haiku-5-5-medium");
});

test("failed runs' cost counts toward the cost per passed task", () => {
  const records = [
    ...implementRuns("sonnet-5-5-low", 10, 10, 0.2),
    ...implementRuns("haiku-5-5-low", 5, 10, 0.1),
    ...implementRuns("haiku-5-5-medium", 10, 10, 0.15),
    ...implementRuns("haiku-5-5-high", 10, 10, 0.3),
  ];
  assert.equal(implementerWinner(implementers(summaries(records))).winner, "haiku-5-5-medium");
});

test("an over-budget configuration never wins, and a reference that did not finish leaves no winner", () => {
  const cheapButOver = [
    ...implementRuns("sonnet-5-5-low", 10, 10, 0.1),
    ...implementRuns("haiku-5-5-low", 3, 3, 0.4),
    ...implementRuns("haiku-5-5-medium", 10, 10, 0.05),
  ];
  const all = summaries(cheapButOver);
  assert.equal(all.find((summary) => summary.key === "implementer/haiku-5-5-low")?.status, "over budget");
  assert.equal(implementerWinner(implementers(all)).winner, "haiku-5-5-medium");
  const referenceOver = summaries([...implementRuns("sonnet-5-5-low", 4, 4, 0.5), ...implementRuns("haiku-5-5-medium", 10, 10, 0.05)]);
  assert.equal(implementerWinner(implementers(referenceOver)).winner, undefined);
});

test("plan review needs 80% caught and at most 1 in 5 clean lists flagged, then picks the cheapest", () => {
  const boundary = { caught: 12, defects: 15, cleanRaised: 1, clean: 5 };
  const records = [
    ...reviewRuns("haiku-5-5-low", "plan-review", { ...boundary, caught: 11, costPerRun: 0.01 }),
    ...reviewRuns("haiku-5-5-medium", "plan-review", { ...boundary, costPerRun: 0.03 }),
    ...reviewRuns("haiku-5-5-high", "plan-review", { ...boundary, cleanRaised: 2, costPerRun: 0.02 }),
    ...reviewRuns("sonnet-5-5-low", "plan-review", { ...boundary, caught: 15, cleanRaised: 0, costPerRun: 0.09 }),
  ];
  const verdict = planReviewWinner(reviewers(summaries(records, 20)));
  assert.equal(verdict.winner, "haiku-5-5-medium");
});

test("code review at 5% missed and 15% clean blocked qualifies; nobody qualifying moves reviewers up a tier", () => {
  const records = [
    ...reviewRuns("haiku-5-5-low", "code-review", { caught: 19, defects: 20, cleanRaised: 3, clean: 20, costPerRun: 0.05 }),
    ...reviewRuns("haiku-5-5-medium", "code-review", { caught: 18, defects: 20, cleanRaised: 0, clean: 20, costPerRun: 0.01 }),
  ];
  const verdict = codeReviewWinner(reviewers(summaries(records, 40)));
  assert.equal(verdict.winner, "haiku-5-5-low");
  const none = codeReviewWinner(reviewers(summaries(reviewRuns("haiku-5-5-low", "code-review", { caught: 18, defects: 20, cleanRaised: 0, clean: 20, costPerRun: 0.05 }), 40)));
  assert.equal(none.winner, undefined);
  assert.match(none.reason, /move reviewers up a model tier/);
});

test("results aggregate runs per configuration with status and cost", () => {
  const records = [...implementRuns("haiku-5-5-low", 2, 4, 0.1), ...implementRuns("haiku-5-5-medium", 1, 1, 0.01)];
  const all = summaries(records, 4, 0.5);
  const low = all.find((summary) => summary.key === "implementer/haiku-5-5-low")!;
  assert.deepEqual([low.status, low.runs, low.implement.passed], ["complete", 4, 2]);
  assert.ok(Math.abs(low.costUsd - 0.4) < 1e-9);
  assert.equal(all.find((summary) => summary.key === "implementer/haiku-5-5-medium")?.status, "incomplete");
  assert.equal(all.find((summary) => summary.key === "implementer/haiku-5-5-high")?.status, "incomplete");
});

test("results table lists pass rate, cost and turns per implementer candidate", () => {
  const records = implementRuns("haiku-5-5-low", 3, 4, 0.1).map((record, index) => ({ ...record, maxTurns: index + 1 }));
  const table = renderResults(summaries(records, 4, 1));
  assert.match(table, /\| haiku-5-5-low \| complete \| 4 \| 75% \| \$0\.40 \| \$0\.133 \| 2\.5 \/ 4 \|/);
});
