export type Phase = "baseline" | "align" | "plan" | "implement" | "evaluate" | "merge" | "memory";

export class GiveUpError extends Error {
  phase: Phase;

  constructor(phase: Phase, message: string) {
    super(message);
    this.name = "GiveUpError";
    this.phase = phase;
  }
}

export class PausedError extends GiveUpError {
  constructor(message: string) {
    super("baseline", message);
    this.name = "PausedError";
  }
}
