import type { HarnessEvent } from "../harness/harness.ts";
import { eventCostUsd } from "../harness/pi.ts";
import { CENTS_PER_USD } from "./limits.ts";
import type { RunRecord, TaskKind } from "./records.ts";

const CENT_FLOAT_TOLERANCE = 1e-6;

// One cap covers one task run, however many sessions the run starts.
export class CostCap {
  #limitUsd: number;
  #spentUsd = 0;

  constructor(limitUsd: number) {
    this.#limitUsd = limitUsd;
  }

  get spentUsd(): number {
    return this.#spentUsd;
  }

  get exceeded(): boolean {
    return this.#spentUsd >= this.#limitUsd;
  }

  watch(kill: () => void): (event: HarnessEvent) => void {
    return (event) => {
      this.#spentUsd += eventCostUsd(event);
      if (this.exceeded) kill();
    };
  }
}

export function configurationShareUsd(budgetUsd: number, configurationCount: number): number {
  return budgetUsd / configurationCount;
}

export interface BudgetEstimate {
  perConfigurationUsd: Record<string, number>;
  totalUsd: number;
}

// Each pilot run is one configuration's measured cost for one task kind; the full bench repeats it for every task of that kind.
export function estimateBudget(pilot: readonly RunRecord[], taskCounts: Record<TaskKind, number>, repetitions: number): BudgetEstimate {
  const perConfigurationUsd: Record<string, number> = {};
  for (const run of pilot) {
    const projected = run.costUsd * taskCounts[run.kind] * repetitions;
    perConfigurationUsd[run.config] = (perConfigurationUsd[run.config] ?? 0) + projected;
  }
  for (const key of Object.keys(perConfigurationUsd)) perConfigurationUsd[key] = roundUpToCent(perConfigurationUsd[key]!);
  const totalUsd = Object.values(perConfigurationUsd).reduce((sum, usd) => sum + usd, 0);
  return { perConfigurationUsd, totalUsd: roundUpToCent(totalUsd) };
}

function roundUpToCent(usd: number): number {
  return Math.ceil(usd * CENTS_PER_USD - CENT_FLOAT_TOLERANCE) / CENTS_PER_USD;
}
