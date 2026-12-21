import type { CommandOutput } from "./container.ts";
import type { RunContext } from "./context.ts";
import type { Phase } from "./errors.ts";
import { sandboxFor } from "./extensions/call.ts";

type Stage = "install" | "test" | "lint" | "typecheck";

async function recordedStage(context: RunContext, phase: Phase, stage: Stage, command: string, attempt: number): Promise<CommandOutput> {
  const job = { image: context.config.sandbox_image, worktree: context.worktree, name: `egf-${context.id}-${stage}-${Date.now()}`, command };
  const sandbox = sandboxFor(phase);
  const output = await (stage === "install" ? sandbox.install(job) : sandbox.test(job));
  context.db.recordStep({
    runId: context.id,
    phase,
    role: `container-${stage}`,
    attempt,
    status: output.ok ? "ok" : output.timedOut ? "killed" : "failed",
    durationMs: output.durationMs,
    detail: output.ok ? undefined : output.output,
  });
  return output;
}

export function installDependencies(context: RunContext, phase: Phase, command: string): Promise<CommandOutput> {
  return recordedStage(context, phase, "install", command, 1);
}

export function runCheckCommand(context: RunContext, phase: Phase, stage: "lint" | "typecheck", command: string): Promise<CommandOutput> {
  return recordedStage(context, phase, stage, command, 1);
}

export function runSuite(context: RunContext, phase: Phase, attempt = 1): Promise<CommandOutput> {
  return recordedStage(context, phase, "test", context.config.test_command, attempt);
}
