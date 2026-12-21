import { rmSync } from "node:fs";
import { join } from "node:path";
import type { CommandOutput } from "../container.ts";
import type { RunContext } from "../context.ts";
import { GiveUpError, ParkedError } from "../errors.ts";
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
  if (context.config.align_gate && !context.state.agentRun()) throw new GiveUpError("baseline", "the Align gate needs a request delegated in the tracker; a request from a file has no requester to approve it");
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

// Docker's own failures: it could not run the container (125, 126, 127) or the kernel killed it (137, usually out of memory).
const DOCKER_CANNOT_RUN = 125;
const DOCKER_CANNOT_INVOKE = 126;
const DOCKER_COMMAND_NOT_FOUND = 127;
const KILLED_BY_KERNEL = 137;
const DOCKER_FAILURE_EXIT_CODES: ReadonlySet<number> = new Set([DOCKER_CANNOT_RUN, DOCKER_CANNOT_INVOKE, DOCKER_COMMAND_NOT_FOUND, KILLED_BY_KERNEL]);

// Only a test command that ran and failed makes main red; a container that did not run, ran out of memory or timed out says nothing about main.
export function assertMainGreen(suite: Pick<CommandOutput, "ok" | "output" | "timedOut" | "exitCode">): void {
  if (suite.ok) return;
  if (didNotRun(suite)) throw new GiveUpError("baseline", `the baseline test run did not finish (exit ${suite.exitCode ?? "none"}, timed out: ${suite.timedOut}):\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
  throw new ParkedError("baseline", "repository_paused", `main is red; the baseline check failed:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
}

function didNotRun(suite: Pick<CommandOutput, "timedOut" | "exitCode">): boolean {
  if (suite.timedOut || suite.exitCode === null) return true;
  return suite.exitCode !== undefined && DOCKER_FAILURE_EXIT_CODES.has(suite.exitCode);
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
