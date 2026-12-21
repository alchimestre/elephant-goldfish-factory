import type { ModelPin } from "../models.ts";
import type { TaskKind } from "./records.ts";

export type Family = "implementer" | "reviewer";

export interface Candidate {
  id: string;
  pin: ModelPin;
  reference: boolean;
}

export interface BenchConfiguration {
  key: string;
  family: Family;
  candidate: Candidate;
}

const piPin = (model: string, effort: string): ModelPin => ({ harness: "pi", provider: "anthropic", model, effort });

export const CANDIDATES: readonly Candidate[] = [
  { id: "haiku-5-5-low", pin: piPin("claude-haiku-5-5", "low"), reference: false },
  { id: "haiku-5-5-medium", pin: piPin("claude-haiku-5-5", "medium"), reference: false },
  { id: "haiku-5-5-high", pin: piPin("claude-haiku-5-5", "high"), reference: false },
  { id: "sonnet-5-5-low", pin: piPin("claude-sonnet-5-5", "low"), reference: true },
];

export const FAMILIES: readonly Family[] = ["implementer", "reviewer"];

export const KINDS_BY_FAMILY: Record<Family, readonly TaskKind[]> = {
  implementer: ["implement"],
  reviewer: ["plan-review", "code-review"],
};

export function benchConfigurations(): BenchConfiguration[] {
  return FAMILIES.flatMap((family) => CANDIDATES.map((candidate) => ({ key: `${family}/${candidate.id}`, family, candidate })));
}
