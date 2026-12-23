import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import { RunCaps, taskFailureOptions, TOTAL_IMPLEMENTER_ATTEMPTS } from "../caps.ts";
import { allowedChanges, changesOutsideTask, testsNotChanged } from "../changes.ts";
import { killRunContainers } from "../container.ts";
import { recordTurn, type Elephant, type RunContext, type Spec } from "../context.ts";
import { decideTaskFailure, type TaskFailureOption } from "../decision-hooks.ts";
import { GiveUpError } from "../errors.ts";
import { codeLinesChanged } from "../code-checks.ts";
import { changedFilesSince, commitSnapshot, diffFiles, headSha, resetTo } from "../git.ts";
import type { HarnessEvent } from "../harness/harness.ts";
import { FAILURE_TAIL_CHARS, IMPLEMENTER_ATTEMPTS, IMPLEMENTER_TIMEOUT_MS } from "../limits.ts";
import { log, tail } from "../log.ts";
import type { ModelPin } from "../models.ts";
import { baseCommit } from "../reroute.ts";
import { loadRole, roleFilePath } from "../roles.ts";
import { installDependencies, runSuite } from "../suite.ts";
import type { Task } from "../tasks.ts";
import { bulletList, fillTemplate } from "../text.ts";

type Attempt = { passed: true; changed: string[] } | { passed: false; feedback: string };

export type Reroute = Exclude<TaskFailureOption, "continue">;

export interface Rerouted {
  route: Reroute;
  reason: string;
}

// Attempts climb the fixed ladder: implementer, implementer, escalation. Past it the task goes back to Plan or Align, or the run gives up.
export async function implementPhase(context: RunContext, elephant: Elephant, spec: Spec, task: Task, taskIndex: number): Promise<Rerouted | undefined> {
  const { state } = context;
  const recordedBase = state.taskBase(taskIndex);
  const head = headSha(context.git);
  if (recordedBase !== undefined && state.taskDoneHead(taskIndex) === head) return undefined;
  const base = recordedBase ?? head;
  if (recordedBase === undefined) state.startTask(taskIndex, base);
  else if (head !== recordedBase) await cleanForNextAttempt(context, recordedBase);
  const resumed = state.resumeTask();
  let feedback = resumed.feedback;
  for (let attempt = resumed.attempt; attempt <= TOTAL_IMPLEMENTER_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "implement");
    log(`implement attempt ${attempt}/${TOTAL_IMPLEMENTER_ATTEMPTS}: ${task.title}`);
    const outcome = await runAttempt(context, spec, task, base, attempt, feedback);
    if (outcome.passed) {
      state.recordTaskDone(taskIndex, commitSnapshot(context.git, base, `${context.request.key}: ${task.title}`, outcome.changed));
      return undefined;
    }
    log(`attempt ${attempt} failed: ${tail(outcome.feedback, FAILURE_TAIL_CHARS)}`);
    feedback = outcome.feedback;
    state.recordFeedback(feedback);
    state.startAttempt(attempt + 1);
    if (attempt === TOTAL_IMPLEMENTER_ATTEMPTS) break;
    const choice = await routeAfterFailure(context, elephant, task, attempt, feedback);
    if (choice !== "continue") return { route: choice, reason: feedback };
    await cleanForNextAttempt(context, base);
  }
  const route = await routeAfterFailure(context, elephant, task, TOTAL_IMPLEMENTER_ATTEMPTS, feedback);
  return { route: route as Reroute, reason: feedback };
}

async function routeAfterFailure(context: RunContext, elephant: Elephant, task: Task, attempt: number, feedback: string): Promise<TaskFailureOption> {
  const options = taskFailureOptions(new RunCaps(context.state), attempt);
  if (options.length === 0) throw new GiveUpError("implement", `the task failed ${attempt} attempts and no re-plan or re-align is left:\n${feedback}`);
  const ladderPosition = `${rungName(attempt)}. Next on failure: ${nextRungName(attempt)}.`;
  return (await decideTaskFailure(context, elephant, { ladderPosition, task, failureTail: feedback, options })).choice;
}

function rungName(attempt: number): string {
  return attempt <= IMPLEMENTER_ATTEMPTS ? `implementer attempt ${attempt} of ${IMPLEMENTER_ATTEMPTS}` : "the escalation attempt";
}

function nextRungName(attempt: number): string {
  if (attempt < IMPLEMENTER_ATTEMPTS) return `implementer attempt ${attempt + 1} of ${IMPLEMENTER_ATTEMPTS}`;
  return attempt < TOTAL_IMPLEMENTER_ATTEMPTS ? "the escalation attempt" : "re-plan";
}

// The running total over every committed task, checked after each one.
export function assertDiffWithinCap(context: RunContext, spec: Spec): void {
  const lines = codeLinesChanged(diffFiles(context.git, baseCommit(context)), spec.path, context.config.test_globs);
  const cap = context.config.diff_cap_lines;
  if (lines > cap) throw new GiveUpError("implement", `the change is ${lines} changed code lines after this task, over the cap of ${cap}; split the request`);
}

// Ignored files (installed dependencies) survive a plain reset, so a failed attempt's leftovers are removed and the install redone.
async function cleanForNextAttempt(context: RunContext, base: string): Promise<void> {
  resetTo(context.git, base, true);
  const command = context.config.install_command;
  if (!command) return;
  const install = await installDependencies(context, "implement", command);
  if (!install.ok) throw new GiveUpError("implement", `install_command failed after a reset:\n${tail(install.output, FAILURE_TAIL_CHARS)}`);
}

export async function runAttempt(context: RunContext, spec: Spec, task: Task, base: string, attempt: number, feedback: string): Promise<Attempt> {
  const { role, pin } = rungOf(context, attempt);
  const session = context.harnesses.implementer.start({
    worktree: context.worktree,
    pin,
    token: context.env.anthropicToken,
    roleFile: roleFilePath("implementer"),
  });
  const eventLog = join(context.dir, `implement-${attempt}.jsonl`);
  const onEvent = (event: HarnessEvent) => appendFileSync(eventLog, `${JSON.stringify(event)}\n`);
  const turn = await session.send(taskPrompt(context, spec, task, feedback), { timeoutMs: IMPLEMENTER_TIMEOUT_MS, onEvent });
  await session.close();
  if (turn.status !== "ok") await killRunContainers(context.id);
  recordTurn(context, { phase: "implement", role, pin, attempt }, turn);
  if (turn.status !== "ok") return failure(turn.summary, `the session ${turn.status}: ${turn.detail ?? ""}`);
  const rejection = checkChanges(context, task, base);
  if (rejection.problem) return failure(turn.summary, rejection.problem);
  const suite = await runSuite(context, "implement", attempt);
  if (!suite.ok) return failure(turn.summary, `the full suite is red:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
  return { passed: true, changed: rejection.changed };
}

function rungOf(context: RunContext, attempt: number): { role: string; pin: ModelPin } {
  if (attempt <= IMPLEMENTER_ATTEMPTS) return { role: "implementer", pin: context.models.implementer };
  return { role: "escalation", pin: context.models.escalation };
}

function checkChanges(context: RunContext, task: Task, base: string): { changed: string[]; problem?: string } {
  const changed = changedFilesSince(context.git, base);
  const outside = changesOutsideTask(changed, allowedChanges(task, context.config));
  if (outside.length > 0) return { changed, problem: `files outside the task changed: ${outside.join(", ")}` };
  const untouchedTests = testsNotChanged(task, changed);
  if (untouchedTests.length > 0) return { changed, problem: `named tests were not added or changed: ${untouchedTests.join(", ")}` };
  return { changed };
}

function failure(summary: string, reason: string): Attempt {
  return { passed: false, feedback: `What the previous attempt did: ${summary || "(no summary)"}\nWhy it failed: ${reason}` };
}

function taskPrompt(context: RunContext, spec: Spec, task: Task, feedback: string): string {
  return fillTemplate(loadRole("implementer-task"), {
    task_title: task.title,
    spec_path: spec.path,
    task_files: bulletList(task.files),
    task_acceptance: task.acceptance.join(", "),
    task_tests: bulletList(task.tests),
    test_command: context.config.test_command,
    feedback: feedback ? `A previous attempt failed and was reset.\n${feedback}` : "",
  });
}
