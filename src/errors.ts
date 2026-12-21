export type Phase = "baseline" | "align" | "plan" | "implement" | "evaluate" | "merge" | "memory";

export class GiveUpError extends Error {
  phase: Phase;

  constructor(phase: Phase, message: string) {
    super(message);
    this.name = "GiveUpError";
    this.phase = phase;
  }
}

export type ParkReason = "spec_review" | "usage_window" | "repository_paused";

interface ParkDetail {
  until?: Date;
  round?: number;
}

// Not a give-up: the run keeps its state and waits for what the reason names.
export class ParkedError extends Error {
  phase: Phase;
  reason: ParkReason;
  until: Date | undefined;
  round: number | undefined;

  constructor(phase: Phase, reason: ParkReason, message: string, detail: ParkDetail = {}) {
    super(message);
    this.name = "ParkedError";
    this.phase = phase;
    this.reason = reason;
    this.until = detail.until;
    this.round = detail.round;
  }
}
