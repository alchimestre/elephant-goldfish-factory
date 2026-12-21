import type { FactoryDb } from "./db.ts";
import { GiveUpError, type Phase } from "./errors.ts";

export function assertWithinBudget(db: FactoryDb, runId: string, budgetUsd: number, phase: Phase): void {
  const spent = db.runCostUsd(runId);
  if (spent >= budgetUsd) {
    throw new GiveUpError(phase, `the run budget is spent: $${spent.toFixed(2)} of $${budgetUsd.toFixed(2)}`);
  }
}
