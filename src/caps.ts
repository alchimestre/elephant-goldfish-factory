import { ESCALATION_ATTEMPTS, IMPLEMENTER_ATTEMPTS, MERGE_REDOS, RE_ALIGNS, RE_PLANS, REWORK_ROUNDS, SPEC_REVIEW_ROUNDS } from "./limits.ts";
import type { NonMergeRouteOption, TaskFailureOption } from "./decision-hooks.ts";
import type { StateStore } from "./run-state.ts";

export const CAP_LIMITS = {
  rework_rounds: REWORK_ROUNDS,
  re_plans: RE_PLANS,
  re_aligns: RE_ALIGNS,
  spec_review_rounds: SPEC_REVIEW_ROUNDS,
  merge_redos: MERGE_REDOS,
} as const;

export type CapName = keyof typeof CAP_LIMITS;

export const TOTAL_IMPLEMENTER_ATTEMPTS = IMPLEMENTER_ATTEMPTS + ESCALATION_ATTEMPTS;

const COUNTER_PREFIX = "cap:";

// Counters live in run_state, so a resumed run keeps what it already spent.
export class RunCaps {
  #store: StateStore;

  constructor(store: StateStore) {
    this.#store = store;
  }

  used(cap: CapName): number {
    return Number(this.#store.get(`${COUNTER_PREFIX}${cap}`) ?? 0);
  }

  left(cap: CapName): number {
    return CAP_LIMITS[cap] - this.used(cap);
  }

  take(cap: CapName): void {
    if (this.left(cap) <= 0) throw new Error(`the ${cap} cap is spent`);
    this.record(cap);
  }

  // An answer that is one too many is still counted, so the run can end by giving up instead of failing on a thrown cap.
  record(cap: CapName): void {
    this.#store.set(`${COUNTER_PREFIX}${cap}`, String(this.used(cap) + 1));
  }

  overspent(cap: CapName): boolean {
    return this.used(cap) > CAP_LIMITS[cap];
  }
}

// The ladder after an implementer attempt: another attempt while any is left, then re-plan, then re-align. A spent cap drops its option.
export function taskFailureOptions(caps: RunCaps, attempt: number): TaskFailureOption[] {
  const options: TaskFailureOption[] = [];
  if (attempt < TOTAL_IMPLEMENTER_ATTEMPTS) options.push("continue");
  if (caps.left("re_plans") > 0) options.push("re_plan");
  if (caps.left("re_aligns") > 0) options.push("re_align");
  return options;
}

// Give-up is always offered, so a run whose routes are all spent still ends cleanly.
export function nonMergeOptions(caps: RunCaps): NonMergeRouteOption[] {
  const options: NonMergeRouteOption[] = ["give_up"];
  if (caps.left("re_aligns") > 0) options.push("re_align");
  if (caps.left("re_plans") > 0) options.push("re_plan");
  if (caps.left("rework_rounds") > 0) options.push("rework");
  return options;
}
