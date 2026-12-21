import { ensureImage } from "../container.ts";
import type { RunContext } from "../context.ts";
import { GiveUpError, PausedError } from "../errors.ts";
import { headSha, resetTo } from "../git.ts";
import { FAILURE_TAIL_CHARS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { installDependencies, runSuite } from "../suite.ts";

export async function baselinePhase(context: RunContext): Promise<void> {
  if (context.config.paused) throw new GiveUpError("baseline", "the repository is paused (paused: true in the factory config)");
  if (context.config.align_gate) throw new GiveUpError("baseline", "align_gate is not supported by the walking skeleton");
  await pullImage(context);
  await installStep(context);
  const baseline = await runSuite(context, "baseline");
  resetTo(context.git, headSha(context.git), false);
  if (!baseline.ok) {
    throw new PausedError(`main is red; the baseline check failed:\n${tail(baseline.output, FAILURE_TAIL_CHARS)}`);
  }
  log("baseline green");
}

async function pullImage(context: RunContext): Promise<void> {
  try {
    await ensureImage(context.config.sandbox_image);
  } catch (error) {
    throw new GiveUpError("baseline", (error as Error).message);
  }
}

async function installStep(context: RunContext): Promise<void> {
  const command = context.config.install_command;
  if (!command) return;
  const install = await installDependencies(context, "baseline", command);
  if (!install.ok) throw new GiveUpError("baseline", `install_command failed:\n${tail(install.output, FAILURE_TAIL_CHARS)}`);
}
