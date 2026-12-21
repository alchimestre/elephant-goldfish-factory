import { rmSync } from "node:fs";
import { join } from "node:path";
import type { CommandOutput } from "../container.ts";
import type { RunContext } from "../context.ts";
import { GiveUpError, PausedError } from "../errors.ts";
import { sandboxFor } from "../extensions/call.ts";
import { cloneReadOnly, headSha, resetTo } from "../git.ts";
import { FAILURE_TAIL_CHARS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { installDependencies, runSuite } from "../suite.ts";
import { assertTrackerColumns } from "../tracker/columns.ts";

const MAIN_CHECK_DIR = "main-check";

// A run that holds a branch checks the latest main on a clone; its own config predates the pause.
export async function baselinePhase(context: RunContext, holdsBranch = false): Promise<void> {
  if (!holdsBranch && context.config.paused) throw new GiveUpError("baseline", "the repository is paused (paused: true in the factory config)");
  if (context.config.align_gate) throw new GiveUpError("baseline", "align_gate is not supported by the walking skeleton");
  await checkTrackerColumns(context);
  await pullImage(context);
  if (holdsBranch) await checkLatestMain(context);
  else await checkMain(context);
  log("baseline green");
}

export async function checkLatestMain(context: RunContext): Promise<void> {
  const dir = join(context.dir, MAIN_CHECK_DIR);
  rmSync(dir, { recursive: true, force: true });
  cloneReadOnly({ ...context.git, cwd: context.dir }, context.repoUrl, dir, MAIN_CHECK_DIR);
  try {
    await checkMain({ ...context, worktree: dir, git: { ...context.git, cwd: dir } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function assertMainGreen(suite: Pick<CommandOutput, "ok" | "output">): void {
  if (suite.ok) return;
  throw new PausedError(`main is red; the baseline check failed:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
}

async function checkMain(context: RunContext): Promise<void> {
  await installStep(context);
  const suite = await runSuite(context, "baseline");
  resetTo(context.git, headSha(context.git), false);
  assertMainGreen(suite);
}

async function checkTrackerColumns(context: RunContext): Promise<void> {
  try {
    await assertTrackerColumns(context.env, context.config);
  } catch (error) {
    throw new GiveUpError("baseline", `the tracker check failed: ${(error as Error).message}`);
  }
}

async function pullImage(context: RunContext): Promise<void> {
  try {
    await sandboxFor("baseline").ensureImage(context.config.sandbox_image);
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
