import type { FactoryDb } from "./db.ts";
import { RunClock } from "./clock.ts";
import { GiveUpError, type Phase } from "./errors.ts";
import { MS_PER_MINUTE, RUN_BUDGET_RESERVE, RUN_DEADLINE_MS } from "./limits.ts";
import { RunState } from "./run-state.ts";

// The reserve is held back for the memory update, which is the only phase allowed to spend it.
export function spendLimitUsd(budgetUsd: number, reserveReleased: boolean): number {
  return reserveReleased ? budgetUsd : budgetUsd * (1 - RUN_BUDGET_RESERVE);
}

export function assertWithinBudget(db: FactoryDb, runId: string, budgetUsd: number, phase: Phase): void {
  const spent = db.runCostUsd(runId);
  const limit = spendLimitUsd(budgetUsd, phase === "memory");
  if (spent >= limit) {
    throw new GiveUpError(phase, `the run budget is spent: $${spent.toFixed(2)} of $${limit.toFixed(2)} ($${budgetUsd.toFixed(2)} less the reserve that closes the run)`);
  }
}

// Like the budget reserve, the memory update that closes a run is exempt: a run that gave up on the deadline still records what it learned.
export function assertWithinDeadline(db: FactoryDb, runId: string, phase: Phase, now: () => number = Date.now): void {
  if (phase === "memory") return;
  const elapsed = new RunClock(new RunState(db, runId), now).elapsedMs();
  if (elapsed >= RUN_DEADLINE_MS) {
    throw new GiveUpError(phase, `the run deadline passed: ${Math.round(elapsed / MS_PER_MINUTE)} active minutes of ${RUN_DEADLINE_MS / MS_PER_MINUTE}`);
  }
}
