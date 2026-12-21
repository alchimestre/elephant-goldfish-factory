import { assertWithinBudget, assertWithinDeadline } from "./budget.ts";
import type { RunContext } from "./context.ts";
import { GiveUpError, ParkedError, type Phase } from "./errors.ts";
import type { TurnResult } from "./harness/harness.ts";
import { HARNESS_CRASH_LIMIT } from "./limits.ts";
import { RunState } from "./run-state.ts";

const USAGE_LIMIT_ERROR = /usage[ _-]limit|rate[ _-]?limit|\b429\b/i;
const CRASH_STREAK_KEY = "crash_streak";

// Runs after every goldfish turn and every elephant call, once the turn's spend is recorded.
export function assertAfterTurn(context: RunContext, phase: Phase, role: string, turn: TurnResult): void {
  assertWithinBudget(context.db, context.id, context.config.run_budget_usd, phase);
  assertWithinDeadline(context.db, context.id, phase);
  const state = new RunState(context.db, context.id);
  parkOnUsageLimit(state, phase, role, turn);
  assertNoCrashStreak(state, phase, turn);
}

// The elephant's failed turn is flagged so the resumed process discards it before continuing the session.
function parkOnUsageLimit(state: RunState, phase: Phase, role: string, turn: TurnResult): void {
  if (turn.status !== "failed" || !USAGE_LIMIT_ERROR.test(turn.detail ?? "")) return;
  if (role === "elephant") state.setElephantTurnOpen(true);
  throw new ParkedError(phase, "usage_window", `a usage-limit error stopped the ${role}: ${turn.detail}`);
}

function assertNoCrashStreak(state: RunState, phase: Phase, turn: TurnResult): void {
  const [streakPhase, count] = (state.get(CRASH_STREAK_KEY) ?? "").split(":");
  if (turn.status !== "failed") {
    if (streakPhase) state.set(CRASH_STREAK_KEY, "");
    return;
  }
  const streak = streakPhase === phase ? Number(count) + 1 : 1;
  state.set(CRASH_STREAK_KEY, `${phase}:${streak}`);
  if (streak >= HARNESS_CRASH_LIMIT) throw new GiveUpError(phase, `the harness crashed on ${streak} turns in a row in ${phase}: ${turn.detail ?? "no detail"}`);
}
