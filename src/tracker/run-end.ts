import type { ParkReason, Phase } from "../errors.ts";
import type { RunOutcome } from "./api.ts";

export type RunEnd =
  | { kind: "merged"; sha: string }
  | { kind: "gave_up"; phase: Phase; message: string }
  | { kind: "parked"; reason: ParkReason; message: string; ordinal: number; round: number }
  | { kind: "crashed"; message: string }
  | { kind: "canceled" };

export type ParkedEnd = Extract<RunEnd, { kind: "parked" }>;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export function endSummary(end: RunEnd): string {
  switch (end.kind) {
    case "merged":
      return `Merged ${end.sha}.`;
    case "gave_up":
      return `Gave up in ${end.phase}: ${end.message}`;
    case "parked":
      return `Parked: ${end.message}`;
    case "crashed":
      return `The run process crashed: ${end.message}`;
    case "canceled":
      return "The run was canceled.";
  }
}

export function runOutcome(end: RunEnd, usage: Usage): RunOutcome {
  const text = endSummary(end);
  const succeeded = end.kind === "merged" || end.kind === "parked";
  return succeeded ? { status: "success", output: text, usage } : { status: "failed", error: text, usage };
}
