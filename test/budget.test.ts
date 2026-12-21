import assert from "node:assert/strict";
import { test } from "node:test";
import { assertWithinBudget } from "../src/budget.ts";
import { FactoryDb } from "../src/db.ts";
import { GiveUpError } from "../src/errors.ts";

function dbWithSpend(...costs: number[]): FactoryDb {
  const db = new FactoryDb(":memory:");
  db.createRun({ id: "run-1", repoUrl: "u", requestKey: "k", requestTitle: "t" });
  costs.forEach((costUsd) => db.recordStep({ runId: "run-1", phase: "align", role: "elephant", status: "ok", costUsd }));
  return db;
}

test("a run under its budget may continue", () => {
  assert.doesNotThrow(() => assertWithinBudget(dbWithSpend(0.6, 0.5), "run-1", 2, "plan"));
});

test("a run at or over its budget gives up in the phase that asked", () => {
  assert.throws(
    () => assertWithinBudget(dbWithSpend(0.6, 0.5), "run-1", 1, "implement"),
    (error: unknown) => error instanceof GiveUpError && error.phase === "implement" && /budget/.test(error.message),
  );
});
