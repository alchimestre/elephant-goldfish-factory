import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import { allowedChanges, changesOutsideTask, testsNotChanged } from "../changes.ts";
import { recordTurn, type Elephant, type RunContext, type Spec } from "../context.ts";
import { decideTaskFailure } from "../decision-hooks.ts";
import { GiveUpError } from "../errors.ts";
import { changedFilesSince, commitSnapshot, headSha, resetTo } from "../git.ts";
import type { HarnessEvent } from "../harness/harness.ts";
import { FAILURE_TAIL_CHARS, IMPLEMENTER_ATTEMPTS, IMPLEMENTER_TIMEOUT_MS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { loadRole, roleFilePath } from "../roles.ts";
import { installDependencies, runSuite } from "../suite.ts";
import type { Task } from "../tasks.ts";
import { bulletList, fillTemplate } from "../text.ts";

type Attempt = { passed: true; changed: string[] } | { passed: false; feedback: string };

export async function implementPhase(context: RunContext, elephant: Elephant, spec: Spec, task: Task, taskIndex: number): Promise<void> {
  const { state } = context;
  const recordedBase = state.taskBase(taskIndex);
  const head = headSha(context.git);
  if (recordedBase !== undefined && recordedBase !== head) return;
  const base = recordedBase ?? head;
  if (recordedBase === undefined) state.startTask(taskIndex, base);
  const resumed = state.resumeTask();
  let feedback = resumed.feedback;
  for (let attempt = resumed.attempt; attempt <= IMPLEMENTER_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "implement");
    log(`implement attempt ${attempt}/${IMPLEMENTER_ATTEMPTS}: ${task.title}`);
    const outcome = await runAttempt(context, spec, task, base, attempt, feedback);
    if (outcome.passed) {
      commitSnapshot(context.git, base, `${context.request.key}: ${task.title}`, outcome.changed);
      return;
    }
    log(`attempt ${attempt} failed: ${tail(outcome.feedback, FAILURE_TAIL_CHARS)}`);
    feedback = outcome.feedback;
    state.recordFeedback(feedback);
    state.startAttempt(attempt + 1);
    if (attempt < IMPLEMENTER_ATTEMPTS) await routeAfterFailure(context, elephant, task, attempt, feedback);
    await cleanForNextAttempt(context, base);
  }
  throw new GiveUpError("implement", `the task failed ${IMPLEMENTER_ATTEMPTS} attempts:\n${feedback}`);
}

// Escalation, re-plan and re-align are not built yet, so a retry is the only route offered.
async function routeAfterFailure(context: RunContext, elephant: Elephant, task: Task, attempt: number, feedback: string): Promise<void> {
  const ladderPosition = `implementer attempt ${attempt} of ${IMPLEMENTER_ATTEMPTS}. Next on failure: implementer attempt ${attempt + 1}.`;
  await decideTaskFailure(context, elephant, { ladderPosition, task, failureTail: feedback, options: ["continue"] });
}

// Ignored files (installed dependencies) survive a plain reset, so a failed attempt's leftovers are removed and the install redone.
async function cleanForNextAttempt(context: RunContext, base: string): Promise<void> {
  resetTo(context.git, base, true);
  const command = context.config.install_command;
  if (!command) return;
  const install = await installDependencies(context, "implement", command);
  if (!install.ok) throw new GiveUpError("implement", `install_command failed after a reset:\n${tail(install.output, FAILURE_TAIL_CHARS)}`);
}

async function runAttempt(context: RunContext, spec: Spec, task: Task, base: string, attempt: number, feedback: string): Promise<Attempt> {
  const session = context.harnesses.implementer.start({
    worktree: context.worktree,
    pin: context.models.implementer,
    token: context.env.anthropicToken,
    roleFile: roleFilePath("implementer"),
  });
  const eventLog = join(context.dir, `implement-${attempt}.jsonl`);
  const onEvent = (event: HarnessEvent) => appendFileSync(eventLog, `${JSON.stringify(event)}\n`);
  const turn = await session.send(taskPrompt(context, spec, task, feedback), { timeoutMs: IMPLEMENTER_TIMEOUT_MS, onEvent });
  await session.close();
  recordTurn(context, { phase: "implement", role: "implementer", pin: context.models.implementer, attempt }, turn);
  if (turn.status !== "ok") return failure(turn.summary, `the session ${turn.status}: ${turn.detail ?? ""}`);
  const rejection = checkChanges(context, task, base);
  if (rejection.problem) return failure(turn.summary, rejection.problem);
  const suite = await runSuite(context, "implement", attempt);
  if (!suite.ok) return failure(turn.summary, `the full suite is red:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
  return { passed: true, changed: rejection.changed };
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
