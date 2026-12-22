import { assertWithinBudget, assertWithinDeadline } from "./budget.ts";
import type { RunContext } from "./context.ts";
import { GiveUpError, ParkedError, type Phase } from "./errors.ts";
import type { TurnResult } from "./harness/harness.ts";
import { HARNESS_CRASH_LIMIT, MAX_CONSECUTIVE_USAGE_PARKS } from "./limits.ts";
import { RunState } from "./run-state.ts";

const USAGE_LIMIT_ERROR = /usage[ _-]limit|rate[ _-]?limit|\b429\b/i;
const CRASH_STREAK_KEY = "crash_streak";
const USAGE_PARK_STREAK_KEY = "usage_park_streak";

// Runs after every goldfish turn and every elephant call, once the turn's spend is recorded.
export function assertAfterTurn(context: RunContext, phase: Phase, role: string, turn: TurnResult): void {
  assertWithinBudget(context.db, context.id, context.config.run_budget_usd, phase);
  assertWithinDeadline(context.db, context.id, phase);
  const state = new RunState(context.db, context.id);
  parkOnUsageLimit(state, phase, role, turn);
  assertNoCrashStreak(state, phase, turn);
}

// The elephant's failed turn is flagged so the resumed process discards it before continuing the session.
// The pattern also matches any failure text that mentions a rate limit, so parks with no turn in between are capped.
function parkOnUsageLimit(state: RunState, phase: Phase, role: string, turn: TurnResult): void {
  if (turn.status !== "failed" || !USAGE_LIMIT_ERROR.test(turn.detail ?? "")) {
    if (state.get(USAGE_PARK_STREAK_KEY)) state.set(USAGE_PARK_STREAK_KEY, "");
    return;
  }
  const parks = Number(state.get(USAGE_PARK_STREAK_KEY) ?? 0) + 1;
  state.set(USAGE_PARK_STREAK_KEY, String(parks));
  if (parks > MAX_CONSECUTIVE_USAGE_PARKS) throw new GiveUpError(phase, `the ${role} hit a usage-limit error ${parks} turns in a row: ${turn.detail}`);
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
