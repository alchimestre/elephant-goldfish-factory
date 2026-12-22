import type { HarnessEvent, TurnResult } from "../harness/harness.ts";
import { eventCostUsd } from "../harness/pi.ts";
import { CENTS_PER_USD } from "./limits.ts";
import type { RunRecord, TaskKind } from "./records.ts";

const CENT_FLOAT_TOLERANCE = 1e-6;

// One cap covers one task run, however many sessions the run starts; it also keeps the run's heaviest session.
export class CostCap {
  #limitUsd: number;
  #spentUsd = 0;
  #maxTurns = 0;
  #longestMs = 0;

  constructor(limitUsd: number) {
    this.#limitUsd = limitUsd;
  }

  get spentUsd(): number {
    return this.#spentUsd;
  }

  get remainingUsd(): number {
    return Math.max(0, this.#limitUsd - this.#spentUsd);
  }

  get exceeded(): boolean {
    return this.#spentUsd >= this.#limitUsd;
  }

  get maxTurns(): number {
    return this.#maxTurns;
  }

  get longestMs(): number {
    return this.#longestMs;
  }

  noteSession(turn: TurnResult): void {
    this.#maxTurns = Math.max(this.#maxTurns, turn.turns ?? 0);
    this.#longestMs = Math.max(this.#longestMs, turn.durationMs);
  }

  watch(kill: () => void): (event: HarnessEvent) => void {
    return (event) => {
      this.#spentUsd += eventCostUsd(event);
      if (this.exceeded) kill();
    };
  }
}

export function remainingShareUsd(records: readonly RunRecord[], configurationKey: string, shareUsd: number): number {
  const spentUsd = records.filter((record) => record.config === configurationKey).reduce((total, record) => total + record.costUsd, 0);
  return Math.max(0, shareUsd - spentUsd);
}

export function configurationShareUsd(budgetUsd: number, configurationCount: number): number {
  return budgetUsd / configurationCount;
}

export const BUDGET_HEADROOM = 2;

export const BUDGET_RULE = `The budget is the costliest configuration's projected cost times the number of configurations (each gets an even share), times ${BUDGET_HEADROOM}: the pilot ran only the first task of each kind, so a configuration's real cost can exceed its projection.`;

export interface BudgetEstimate {
  perConfigurationUsd: Record<string, number>;
  totalUsd: number;
  budgetRule: string;
  budgetUsd: number;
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
  const projections = Object.values(perConfigurationUsd);
  const evenShareBudgetUsd = Math.max(0, ...projections) * projections.length;
  return { perConfigurationUsd, totalUsd: roundUpToCent(totalUsd), budgetRule: BUDGET_RULE, budgetUsd: roundUpToCent(evenShareBudgetUsd * BUDGET_HEADROOM) };
}

function roundUpToCent(usd: number): number {
  return Math.ceil(usd * CENTS_PER_USD - CENT_FLOAT_TOLERANCE) / CENTS_PER_USD;
}
