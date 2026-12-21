import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { NO_USAGE, readSessionTotals, usageDelta } from "../src/harness/hermes-usage.ts";

function withStateDb(rows: number[][], body: (file: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "egf-usage-test-"));
  try {
    const file = join(dir, "state.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE sessions (id TEXT, input_tokens INT, output_tokens INT, cache_read_tokens INT, cache_write_tokens INT, estimated_cost_usd REAL)");
    rows.forEach((row, index) => db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)").run(`s${index}`, ...row));
    db.close();
    body(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("session totals count cached tokens as input and sum the cost", () => {
  withStateDb([[14, 1491, 32788, 4971, 0.0612886]], (file) => {
    assert.deepEqual(readSessionTotals(file), { costUsd: 0.0612886, inputTokens: 37773, outputTokens: 1491 });
  });
});

test("a turn's usage is the growth of the session total, so a resumed turn is not double counted", () => {
  const afterAlign = { costUsd: 0.5, inputTokens: 1000, outputTokens: 100 };
  const afterPlan = { costUsd: 0.7, inputTokens: 1500, outputTokens: 160 };
  const plan = usageDelta(afterPlan, afterAlign);
  assert.equal(plan.costUsd.toFixed(2), "0.20");
  assert.deepEqual([plan.inputTokens, plan.outputTokens], [500, 60]);
  assert.deepEqual(usageDelta(afterAlign, NO_USAGE), afterAlign);
});

test("a missing session store reads as unavailable", () => {
  assert.equal(readSessionTotals(join(tmpdir(), "egf-no-such-state.db")), undefined);
});
