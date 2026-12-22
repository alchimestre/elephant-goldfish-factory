import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import type { RunContext, Spec } from "../context.ts";
import { GiveUpError } from "../errors.ts";
import { commitConflictMerge, commitSnapshot, fetchMain, headSha, isAncestor, rebaseOnto, resetTo } from "../git.ts";
import { FAILURE_TAIL_CHARS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { installDependencies } from "../suite.ts";
import type { Task } from "../tasks.ts";
import { runAttempt } from "./implement.ts";

const CONFLICT_KEY = "rebase_conflict";
const CONFLICT_ATTEMPT = 1;
const CONFLICT_MARKER = /^(<{7,}|>{7,})( |$)/m;
const CONFLICT_TASK_TITLE = "Resolve the conflict markers merged in from main: keep the intent of both sides and remove every marker";

export interface ConflictRecord {
  base: string;
  files: string[];
  resolved: boolean;
}

export function conflictRecord(context: RunContext): ConflictRecord | undefined {
  const recorded = context.state.get(CONFLICT_KEY);
  return recorded ? (JSON.parse(recorded) as ConflictRecord) : undefined;
}

export function forgetConflict(context: RunContext): void {
  context.state.set(CONFLICT_KEY, "");
}

export async function syncWithMain(context: RunContext, spec: Spec): Promise<string> {
  await finishConflictTask(context, spec);
  const latestMain = fetchMain(context.git);
  if (!isAncestor(context.git, latestMain, "HEAD")) await rebaseOntoMain(context, spec, latestMain);
  return latestMain;
}

export async function rebaseOntoMain(context: RunContext, spec: Spec, latestMain: string): Promise<void> {
  log("main moved; rebasing");
  try {
    rebaseOnto(context.git, latestMain);
  } catch {
    const merge = commitConflictMerge(context.git, latestMain);
    if (merge.files.length > 0) context.state.set(CONFLICT_KEY, JSON.stringify({ base: merge.commit, files: merge.files, resolved: false }));
    resetTo(context.git, merge.commit, false);
  }
  if (conflictRecord(context)?.resolved === false) await finishConflictTask(context, spec);
  else await reinstall(context);
}

// A dead run resumes here: the conflict commit is recorded before the session starts and the record is closed after the resolution is committed.
export async function finishConflictTask(context: RunContext, spec: Spec): Promise<void> {
  const record = conflictRecord(context);
  if (!record || record.resolved) return;
  if (headSha(context.git) === record.base) await resolveConflict(context, spec, record);
  context.state.set(CONFLICT_KEY, JSON.stringify({ ...record, resolved: true }));
}

async function resolveConflict(context: RunContext, spec: Spec, record: ConflictRecord): Promise<void> {
  resetTo(context.git, record.base, true);
  await reinstall(context);
  assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "merge");
  const task: Task = { title: CONFLICT_TASK_TITLE, files: record.files, acceptance: [], tests: [] };
  const outcome = await runAttempt(context, spec, task, record.base, CONFLICT_ATTEMPT, "");
  if (!outcome.passed) throw new GiveUpError("merge", `the rebase conflict was not resolved:\n${tail(outcome.feedback, FAILURE_TAIL_CHARS)}`);
  const unresolved = record.files.filter((file) => hasConflictMarkers(join(context.worktree, file)));
  if (unresolved.length > 0) throw new GiveUpError("merge", `the rebase conflict was not resolved: conflict markers remain in ${unresolved.join(", ")}`);
  commitSnapshot(context.git, record.base, `${context.request.key}: ${task.title}`, outcome.changed);
}

function hasConflictMarkers(path: string): boolean {
  try {
    return CONFLICT_MARKER.test(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

// Main's own commits can change the manifest, so dependencies are installed again after every rebase.
async function reinstall(context: RunContext): Promise<void> {
  const command = context.config.install_command;
  if (!command) return;
  const install = await installDependencies(context, "merge", command);
  if (!install.ok) throw new GiveUpError("merge", `install_command failed after the rebase:\n${tail(install.output, FAILURE_TAIL_CHARS)}`);
}
