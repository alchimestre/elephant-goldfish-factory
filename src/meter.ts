import type { Harness } from "./harness/harness.ts";
import type { Harnesses } from "./context.ts";
import { IMPLEMENTER_MAX_TURNS, REVIEWER_MAX_TURNS } from "./limits.ts";

export interface SessionLimits {
  remainingUsd: () => number;
  maxTurns?: number;
}

// Neither harness enforces a budget or a turn limit, so every send carries the room the run has left and the role's turn limit.
export function metered(harness: Harness, limits: SessionLimits): Harness {
  return {
    start(spec) {
      const session = harness.start(spec);
      return {
        send: (prompt, options) => session.send(prompt, { ...options, maxCostUsd: limits.remainingUsd(), maxTurns: limits.maxTurns }),
        kill: () => session.kill(),
        close: () => session.close(),
      };
    },
  };
}

export function meterHarnesses(harnesses: Harnesses, remainingUsd: () => number): Harnesses {
  return {
    elephant: metered(harnesses.elephant, { remainingUsd }),
    implementer: metered(harnesses.implementer, { remainingUsd, maxTurns: IMPLEMENTER_MAX_TURNS }),
    planReviewer: metered(harnesses.planReviewer, { remainingUsd, maxTurns: REVIEWER_MAX_TURNS }),
    codeReviewer: metered(harnesses.codeReviewer, { remainingUsd, maxTurns: REVIEWER_MAX_TURNS }),
  };
}
