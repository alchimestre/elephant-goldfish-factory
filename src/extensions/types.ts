import type { FactoryConfig } from "../config.ts";
import type { SandboxBackend } from "../container.ts";
import type { Harnesses } from "../context.ts";
import type { DecisionPointId, OptionOf } from "../decision-points.ts";
import type { Request } from "../request.ts";

export type { SandboxBackend };

export const EXTENSION_PHASES = ["align", "plan", "implement", "evaluate"] as const;
export type ExtensionPhase = (typeof EXTENSION_PHASES)[number];

// A copy: changing it changes nothing in the run.
export interface HookContext {
  runId: string;
  phase: ExtensionPhase;
  worktree: string;
  request: Request;
  config: FactoryConfig;
  log(message: string): void;
}

// `piExtension` is the absolute path of a Pi extension module that registers a tool called `name`.
export interface ToolSlot {
  name: string;
  piExtension: string;
}

// A check adds problems to Evaluate's code checks; it can fail the merge, never pass what the core refused.
export type PhaseHook =
  | { phase: ExtensionPhase; when: "before" | "after"; run(context: HookContext): void | Promise<void> }
  | { phase: "evaluate"; when: "check"; name: string; run(context: HookContext): string[] | Promise<string[]> };

export type HarnessAdapter = (defaults: Harnesses) => Partial<Harnesses>;

// Only the wording of an existing option changes; the option set belongs to the core.
export type DecisionPointOptions = { [Point in DecisionPointId]?: Partial<Record<OptionOf<Point>, string>> };

export interface Extension {
  tools?: ToolSlot[];
  phaseHooks?: PhaseHook[];
  rolePromptAdditions?: Record<string, string>;
  rolePromptReplacements?: Record<string, string>;
  decisionPointOptions?: DecisionPointOptions;
  sandboxBackend?: SandboxBackend;
  harnessAdapter?: HarnessAdapter;
}
