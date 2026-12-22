import { MS_PER_MINUTE } from "../limits.ts";
import type { RunRecord, TaskKind } from "./records.ts";

export const SESSION_LIMIT_HEADROOM = 5;

export const SESSION_LIMIT_RULE = `Per role, the limit is ${SESSION_LIMIT_HEADROOM}x the largest value any pilot session of that role used (the pilot runs only the easiest task of each kind): turns as a whole number, wall-clock rounded up to a whole minute.`;

export interface RoleLimits {
  observedMaxTurns: number;
  observedLongestMs: number;
  maxTurns: number;
  timeoutMs: number;
}

export interface SessionLimits {
  rule: string;
  implementer: RoleLimits;
  reviewer: RoleLimits;
}

const REVIEW_KINDS: readonly TaskKind[] = ["plan-review", "code-review"];

export function deriveSessionLimits(pilot: readonly RunRecord[]): SessionLimits {
  return {
    rule: SESSION_LIMIT_RULE,
    implementer: roleLimits(pilot.filter((run) => run.kind === "implement")),
    reviewer: roleLimits(pilot.filter((run) => REVIEW_KINDS.includes(run.kind))),
  };
}

function roleLimits(runs: readonly RunRecord[]): RoleLimits {
  const observedMaxTurns = Math.max(0, ...runs.map((run) => run.maxTurns ?? 0));
  const observedLongestMs = Math.max(0, ...runs.map((run) => run.longestMs ?? 0));
  return {
    observedMaxTurns,
    observedLongestMs,
    maxTurns: Math.ceil(observedMaxTurns * SESSION_LIMIT_HEADROOM),
    timeoutMs: Math.ceil((observedLongestMs * SESSION_LIMIT_HEADROOM) / MS_PER_MINUTE) * MS_PER_MINUTE,
  };
}
