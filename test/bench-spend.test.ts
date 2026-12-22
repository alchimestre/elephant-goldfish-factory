import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunRecord } from "../src/bench/records.ts";
import { configurationShareUsd, CostCap, estimateBudget, remainingShareUsd } from "../src/bench/spend.ts";

const messageEnd = (total: number) => ({
  type: "message_end",
  message: { role: "assistant", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total } } },
});

test("a task run is killed the moment its sessions spend the cap, across sessions", () => {
  const cap = new CostCap(1);
  let kills = 0;
  const first = cap.watch(() => (kills += 1));
  first(messageEnd(0.6));
  first({ type: "turn_start" });
  assert.equal(kills, 0);
  const second = cap.watch(() => (kills += 1));
  second(messageEnd(0.4));
  assert.equal(kills, 1);
  assert.equal(cap.exceeded, true);
  assert.ok(Math.abs(cap.spentUsd - 1) < 1e-9);
});

test("the budget splits evenly across configurations", () => {
  assert.equal(configurationShareUsd(80, 8), 10);
});

test("the pilot's cost per run scales to every task of its kind, for every repetition", () => {
  const run = (config: string, kind: RunRecord["kind"], costUsd: number): RunRecord => ({ config, task: "t", kind, rep: 1, costUsd, capped: false });
  const pilot = [run("implementer/a", "implement", 0.1), run("reviewer/a", "plan-review", 0.01), run("reviewer/a", "code-review", 0.03)];
  const estimate = estimateBudget(pilot, { implement: 20, "plan-review": 20, "code-review": 20 }, 3);
  assert.deepEqual(estimate.perConfigurationUsd, { "implementer/a": 6, "reviewer/a": 2.4 });
  assert.equal(estimate.totalUsd, 8.4);
  assert.equal(estimate.budgetUsd, 24);
});

test("a task run may spend only what its configuration's share has left", () => {
  const spent = (config: string, costUsd: number): RunRecord => ({ config, task: "t", kind: "implement", rep: 1, costUsd, capped: false });
  const records = [spent("implementer/a", 0.3), spent("implementer/a", 0.5), spent("implementer/b", 0.9)];
  assert.ok(Math.abs(remainingShareUsd(records, "implementer/a", 1) - 0.2) < 1e-9);
  assert.equal(remainingShareUsd(records, "implementer/a", 0.5), 0);
  const cap = new CostCap(remainingShareUsd(records, "implementer/a", 1));
  cap.watch(() => {})(messageEnd(0.1));
  assert.ok(Math.abs(cap.remainingUsd - 0.1) < 1e-9);
});
