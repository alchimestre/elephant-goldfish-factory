import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import { acceptanceIdsNotNamed, addedConflictMarkers, codeLinesChanged, filesOutsideTaskList, isTestFile, protectedPathChanges, testRemovals, type CodeCheck } from "../code-checks.ts";
import { recordTurn, type RunContext, type Spec } from "../context.ts";
import { buildReport, loadReviews, saveReviews, writeReport, type EvaluateReport, type ReviewerResult } from "../evaluate-report.ts";
import { GiveUpError } from "../errors.ts";
import { extensionChecks } from "../extensions/call.ts";
import { diffFiles, git, headSha, resetTo, restoringHead, type FileDiff } from "../git.ts";
import type { HarnessEvent } from "../harness/harness.ts";
import { CODE_REVIEWERS, FAILURE_TAIL_CHARS, REVIEW_DIFF_MAX_CHARS, REVIEWER_ATTEMPTS, REVIEWER_TIMEOUT_MS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { loadRole, roleFilePath } from "../roles.ts";
import { parseVerdict, type CheckVerdict } from "../review.ts";
import { runCheckCommand, runSuite } from "../suite.ts";
import type { Task } from "../tasks.ts";
import { bulletList, fillTemplate } from "../text.ts";
import { checkLatestMain } from "./baseline.ts";
import { syncWithMain } from "./rebase.ts";

// A rerun after main moved starts from the main the branch was just rebased onto and keeps the earlier reviews unless a file in the diff changed.
export interface EvaluateRerun {
  base: string;
  rerunReviewers: boolean;
}

export async function evaluatePhase(context: RunContext, spec: Spec, tasks: Task[], rerun?: EvaluateRerun): Promise<EvaluateReport> {
  const base = rerun?.base ?? (await syncWithMain(context, spec));
  context.state.recordEvaluateBase(base);
  const diff = diffFiles(context.git, base);
  const codeLines = codeLinesChanged(diff, spec.path, context.config.test_globs);
  const codeChecks = [...diffChecks(context, spec, tasks, diff, codeLines, base), acceptanceCheck(context, tasks, diff), ...(await containerChecks(context)), ...(await extensionChecks(context))];
  const codeChecksPassed = codeChecks.every((check) => check.problems.length === 0);
  const reviews = codeChecksPassed ? await reviewsFor(context, spec, tasks, base, diff, rerun?.rerunReviewers ?? true) : [];
  const report = buildReport(codeChecks, reviews);
  writeReport(context.dir, report);
  log(`evaluate: ${report.passed ? "passed" : `blocked\n${report.summary}`}`);
  const cap = context.config.diff_cap_lines;
  if (codeLines > cap) throw new GiveUpError("evaluate", `the change is ${codeLines} changed code lines, over the cap of ${cap}; split the request`);
  return report;
}

function diffChecks(context: RunContext, spec: Spec, tasks: Task[], diff: FileDiff[], codeLines: number, base: string): CodeCheck[] {
  const { config } = context;
  const paths = diff.map((file) => file.path);
  return [
    { name: "files only in the task list", problems: filesOutsideTaskList(paths, tasks, config, spec.path) },
    { name: "protected paths untouched", problems: protectedPathChanges(paths, config) },
    { name: `diff under ${config.diff_cap_lines} changed code lines`, problems: codeLines > config.diff_cap_lines ? [`${codeLines} changed code lines`] : [] },
    { name: "no test deleted or shortened", problems: testRemovals(diff, config.test_globs, tasks) },
    { name: "no conflict markers added", problems: addedConflictMarkers(git(context.git, ["diff", "--no-ext-diff", "--no-color", "--no-prefix", "-U0", base, "HEAD"])) },
  ];
}

function acceptanceCheck(context: RunContext, tasks: Task[], diff: FileDiff[]): CodeCheck {
  const tests = diff.filter((file) => !file.deleted && isTestFile(file.path, context.config.test_globs));
  const texts = tests.map((file) => git(context.git, ["show", `HEAD:${file.path}`]));
  const unnamed = acceptanceIdsNotNamed(tasks.flatMap((task) => task.acceptance), texts);
  return { name: "acceptance check IDs named by tests", problems: unnamed.map((id) => `${id} is named by no new or changed test`) };
}

async function containerChecks(context: RunContext): Promise<CodeCheck[]> {
  const { lint_command, typecheck_command } = context.config;
  const checks: CodeCheck[] = [];
  if (lint_command) checks.push(await containerCheck(context, "lint", lint_command));
  if (typecheck_command) checks.push(await containerCheck(context, "typecheck", typecheck_command));
  checks.push(await suiteCheck(context));
  resetTo(context.git, headSha(context.git), false);
  return checks;
}

// The suite runs on the branch as rebased onto main. A red suite first asks whether main itself is red: that pauses the repository and is not this run's failure.
async function suiteCheck(context: RunContext): Promise<CodeCheck> {
  const name = "full suite green on the rebased branch";
  const suite = await runSuite(context, "evaluate");
  if (suite.ok) return { name, problems: [] };
  await checkLatestMain(context);
  return { name, problems: [`\`${context.config.test_command}\` failed:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`] };
}

async function containerCheck(context: RunContext, stage: "lint" | "typecheck", command: string): Promise<CodeCheck> {
  const output = await runCheckCommand(context, "evaluate", stage, command);
  return { name: `${stage} green`, problems: output.ok ? [] : [`\`${command}\` failed:\n${tail(output.output, FAILURE_TAIL_CHARS)}`] };
}

async function reviewsFor(context: RunContext, spec: Spec, tasks: Task[], base: string, diff: FileDiff[], rerunReviewers: boolean): Promise<ReviewerResult[]> {
  const kept = rerunReviewers ? undefined : loadReviews(context.dir);
  if (kept) return kept;
  const reviews = await runReviewers(context, spec, tasks, base, diff);
  saveReviews(context.dir, reviews);
  return reviews;
}

async function runReviewers(context: RunContext, spec: Spec, tasks: Task[], base: string, diff: FileDiff[]): Promise<ReviewerResult[]> {
  const ids = [...new Set(tasks.flatMap((task) => task.acceptance))];
  const prompt = reviewPrompt(context, spec, ids, base, diff);
  const head = headSha(context.git);
  const results: ReviewerResult[] = [];
  for (let reviewer = 1; reviewer <= CODE_REVIEWERS; reviewer += 1) {
    results.push(await runReviewer(context, prompt, ids, reviewer, head));
  }
  return results;
}

async function runReviewer(context: RunContext, prompt: string, ids: string[], reviewer: number, head: string): Promise<ReviewerResult> {
  let failure = "";
  for (let attempt = 1; attempt <= REVIEWER_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "evaluate");
    const outcome = await reviewAttempt(context, prompt, ids, { reviewer, attempt, head });
    if ("checks" in outcome) return { reviewer, checks: outcome.checks };
    failure = outcome.failure;
    log(`reviewer ${reviewer} attempt ${attempt} failed: ${failure}`);
  }
  return { reviewer, failure };
}

// The sandbox blocks pushes, not commits, so a reviewer's commit is undone by returning to the head taken before the first reviewer.
async function reviewAttempt(context: RunContext, prompt: string, ids: string[], review: { reviewer: number; attempt: number; head: string }): Promise<{ checks: CheckVerdict[] } | { failure: string }> {
  const { reviewer, attempt, head } = review;
  const pin = context.models.code_reviewer;
  const session = context.harnesses.codeReviewer.start({ worktree: context.worktree, pin, token: context.env.anthropicToken, roleFile: roleFilePath("code-reviewer") });
  const eventLog = join(context.dir, `evaluate-review-${reviewer}-${attempt}.jsonl`);
  const onEvent = (event: HarnessEvent) => appendFileSync(eventLog, `${JSON.stringify(event)}\n`);
  const turn = await restoringHead(context.git, head, async () => {
    const reply = await session.send(prompt, { timeoutMs: REVIEWER_TIMEOUT_MS, onEvent });
    await session.close();
    return reply;
  });
  recordTurn(context, { phase: "evaluate", role: `code-reviewer-${reviewer}`, pin, attempt }, turn);
  if (turn.status !== "ok") return { failure: `the session ${turn.status}: ${turn.detail ?? ""}` };
  try {
    return { checks: parseVerdict(turn.summary, ids, context.worktree) };
  } catch (error) {
    return { failure: (error as Error).message };
  }
}

function reviewPrompt(context: RunContext, spec: Spec, ids: string[], base: string, diff: FileDiff[]): string {
  const fullDiff = git(context.git, ["diff", "--no-ext-diff", base, "HEAD"]);
  const truncated = fullDiff.length > REVIEW_DIFF_MAX_CHARS;
  return fillTemplate(loadRole("code-reviewer-task"), {
    spec_path: spec.path,
    acceptance_ids: ids.join(", "),
    base,
    changed_files: bulletList(diff.map((file) => file.path)),
    diff: truncated ? `${fullDiff.slice(0, REVIEW_DIFF_MAX_CHARS)}\n[diff truncated; read the changed files]` : fullDiff,
  });
}
