import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { killRunContainers } from "./container.ts";
import type { Elephant, RunBase, RunContext } from "./context.ts";
import { FactoryDb, type StoredRun } from "./db.ts";
import { stringEnv, type FactoryEnv } from "./env.ts";
import type { Phase } from "./errors.ts";
import { git, headSha, resetTo } from "./git.ts";
import { HERMES_HOME_DIR, stopGateway } from "./harness/hermes.ts";
import { DEAD_RUN_RETRY_MS, GATEWAY_EXIT_WAIT_MS, GATEWAY_POLL_MS } from "./limits.ts";
import { log } from "./log.ts";
import { REPO_ROOT } from "./paths.ts";
import { killRecordedGroup, startProcess } from "./process.ts";
import { deadRuns, isProcessAlive, PARKED_UNTIL_KEY, parkedRunsFor } from "./run-state.ts";
import { installDependencies } from "./suite.ts";
import { RUN_PROCESS_TIMEOUT_MS } from "./tracker/constants.ts";

const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const REBASE_DIRECTORIES = ["rebase-merge", "rebase-apply"];

// A SIGKILLed run process leaves its sessions, the elephant's gateway and any run container working on the worktree.
export async function stopLeftovers(base: RunBase): Promise<void> {
  for (const group of base.state.trackedProcessGroups()) {
    killRecordedGroup(group.pid, group.startedAt, "SIGKILL");
    base.state.forgetProcessGroup(group.pid);
  }
  const gateway = stopGateway(join(base.dir, HERMES_HOME_DIR));
  if (gateway !== undefined) await waitForExit(gateway);
  await killRunContainers(base.id);
}

async function waitForExit(pid: number): Promise<void> {
  for (let waited = 0; waited < GATEWAY_EXIT_WAIT_MS && isProcessAlive(pid); waited += GATEWAY_POLL_MS) await sleep(GATEWAY_POLL_MS);
}

// Back to the last commit: the interrupted step's uncommitted changes, ignored files and a half-done rebase are dropped.
export async function restoreWorktree(context: RunContext, phase: Phase): Promise<void> {
  if (REBASE_DIRECTORIES.some((directory) => existsSync(join(context.worktree, ".git", directory)))) git(context.git, ["rebase", "--abort"]);
  resetTo(context.git, headSha(context.git), true);
  const command = context.config.install_command;
  if (!command) return;
  const install = await installDependencies(context, phase, command);
  if (!install.ok) throw new Error(`install_command failed while restoring the worktree:\n${install.output}`);
}

// A killed elephant turn is flagged so the next process discards it before resuming the session.
export function trackElephantTurns(base: RunBase, session: Elephant): Elephant {
  return {
    async send(prompt, options) {
      base.state.setElephantTurnOpen(true);
      const turn = await session.send(prompt, options);
      base.state.setElephantTurnOpen(false);
      if (turn.sessionId) base.db.updateRun(base.id, { elephantSessionId: turn.sessionId });
      return turn;
    },
    kill: () => session.kill(),
    close: () => session.close(),
  };
}

const lastResumeAttemptAt = new Map<string, number>();

// Called on every daemon pass: a run whose resume failed is tried again only after a pause, so an outage does not loop.
export async function resumeDeadRuns(env: FactoryEnv, now: number = Date.now()): Promise<void> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  const dead = deadRuns(db, db.runsWithStatus("running")).filter((run) => now - (lastResumeAttemptAt.get(run.id) ?? -DEAD_RUN_RETRY_MS) >= DEAD_RUN_RETRY_MS);
  db.close();
  for (const run of dead) {
    lastResumeAttemptAt.set(run.id, now);
    log(`resuming run ${run.id}: its run process ${run.pid} is dead`);
    await resumeInProcess(run.id);
  }
}

// Only a run parked for a usage window resumes by the clock; the other reasons wait on a person.
export function dueParkedRuns(db: FactoryDb, now: number): StoredRun[] {
  return parkedRunsFor(db, "usage_window").filter((run) => {
    const until = db.getState(run.id, PARKED_UNTIL_KEY);
    return until !== undefined && Date.parse(until) <= now;
  });
}

export async function resumeParkedRuns(env: FactoryEnv, now: number = Date.now()): Promise<void> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  const due = dueParkedRuns(db, now);
  db.close();
  for (const run of due) {
    log(`resuming run ${run.id}: its usage window has reset`);
    await resumeInProcess(run.id);
  }
}

export async function resumeInProcess(runId: string): Promise<void> {
  const result = await startProcess(process.execPath, [CLI_ENTRY, "resume", runId], {
    env: stringEnv(process.env),
    timeoutMs: RUN_PROCESS_TIMEOUT_MS,
    onStderrLine: (line) => console.error(line),
  }).result;
  log(`resume of run ${runId} ended with exit code ${result.code}`);
}
