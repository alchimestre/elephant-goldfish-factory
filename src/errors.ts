export type Phase = "baseline" | "align" | "plan" | "implement" | "merge";

export class GiveUpError extends Error {
  phase: Phase;

  constructor(phase: Phase, message: string) {
    super(message);
    this.name = "GiveUpError";
    this.phase = phase;
  }
}
