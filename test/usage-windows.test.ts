import assert from "node:assert/strict";
import { test } from "node:test";
import { FactoryDb } from "../src/db.ts";
import { USAGE_PARK_FALLBACK_MS } from "../src/limits.ts";
import { dueParkedRuns } from "../src/resume.ts";
import { PARK_REASON_KEY, PARKED_UNTIL_KEY } from "../src/run-state.ts";
import { exhaustedUntil, logExhaustedWindows, parseUsageWindows, usageResetAt } from "../src/usage-windows.ts";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const SESSION_RESET = "2026-12-21T15:50:00+00:00";
const WEEK_RESET = "2026-12-23T06:00:00+00:00";

const report = (session: number, week: number) =>
  JSON.stringify({
    provider: "anthropic",
    windows: [
      { label: "Current session", used_percent: session, resets_at: SESSION_RESET, detail: null },
      { label: "Current week", used_percent: week, resets_at: WEEK_RESET, detail: null },
    ],
  });

test("a window that reads exhausted is logged and never parks the run", async () => {
  await assert.doesNotReject(logExhaustedWindows(async () => report(100, 37), () => NOW));
});

test("when several windows are exhausted the run waits for the latest reset", () => {
  assert.equal(exhaustedUntil(parseUsageWindows(report(100, 100)), NOW)?.toISOString(), "2026-12-23T06:00:00.000Z");
});

test("an unreadable usage report is not an error", async () => {
  await assert.doesNotReject(logExhaustedWindows(async () => "not json", () => NOW));
  await assert.doesNotReject(logExhaustedWindows(async () => Promise.reject(new Error("hermes usage exited 1")), () => NOW));
});

test("a window with no reset time parks for the backoff", async () => {
  const noReset = JSON.stringify({ windows: [{ label: "Current session", used_percent: 100, resets_at: null }] });
  assert.equal((await usageResetAt(async () => noReset, () => NOW)).getTime(), NOW + USAGE_PARK_FALLBACK_MS);
});

test("after a usage-limit error the reset comes from the windows, or a short wait when none is exhausted", async () => {
  assert.equal((await usageResetAt(async () => report(100, 10), () => NOW)).toISOString(), "2026-12-21T15:50:00.000Z");
  assert.equal((await usageResetAt(async () => report(10, 10), () => NOW)).getTime(), NOW + USAGE_PARK_FALLBACK_MS);
});

test("the daemon resumes a parked run only after its reset, and leaves runs parked for other reasons", () => {
  const db = new FactoryDb(":memory:");
  for (const id of ["waiting", "due", "spec-review"]) db.createRun({ id, repoUrl: "u", requestKey: "k", requestTitle: "t" });
  for (const id of ["waiting", "due", "spec-review"]) db.updateRun(id, { status: "parked" });
  for (const id of ["waiting", "due"]) db.setState(id, PARK_REASON_KEY, "usage_window");
  db.setState("spec-review", PARK_REASON_KEY, "spec_review");
  db.setState("spec-review", PARKED_UNTIL_KEY, new Date(NOW - 1).toISOString());
  db.setState("waiting", PARKED_UNTIL_KEY, new Date(NOW + 1).toISOString());
  db.setState("due", PARKED_UNTIL_KEY, new Date(NOW).toISOString());
  assert.deepEqual(dueParkedRuns(db, NOW).map((run) => run.id), ["due"]);
});
