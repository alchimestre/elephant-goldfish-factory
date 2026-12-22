import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunRecord } from "../src/bench/records.ts";
import { deriveSessionLimits } from "../src/bench/session-limits.ts";

const run = (kind: RunRecord["kind"], maxTurns: number, longestMs: number): RunRecord => ({ config: "c", task: "t", kind, rep: 1, costUsd: 0, capped: false, maxTurns, longestMs });

test("each role's limits are five times its heaviest pilot session; reviewers pool plan and code review", () => {
  const limits = deriveSessionLimits([run("implement", 12, 90_000), run("implement", 30, 61_000), run("plan-review", 5, 20_000), run("code-review", 9, 100_000)]);
  assert.deepEqual(limits.implementer, { observedMaxTurns: 30, observedLongestMs: 90_000, maxTurns: 150, timeoutMs: 480_000 });
  assert.deepEqual(limits.reviewer, { observedMaxTurns: 9, observedLongestMs: 100_000, maxTurns: 45, timeoutMs: 540_000 });
});
