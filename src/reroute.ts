import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nonMergeOptions, RunCaps } from "./caps.ts";
import type { Elephant, RunBase, RunContext, Spec } from "./context.ts";
import { decideNonMergeRoute } from "./decision-hooks.ts";
import { renderReport, type EvaluateReport } from "./evaluate-report.ts";
import { GiveUpError } from "./errors.ts";
import { git, mergeBase, resetTo } from "./git.ts";
import type { Reroute } from "./phases/implement.ts";
import { writeTaskFile } from "./phases/plan.ts";
import { reworkPhase } from "./phases/rework.ts";
import { restoreWorktree } from "./resume.ts";

const ROUTE_NOTE_KEY = "route_note";

// What the elephant is told when Align or Plan runs again after a failure; empty on a first pass.
export function routeNote(context: Pick<RunBase, "db" | "id">): string {
  const note = context.db.getState(context.id, ROUTE_NOTE_KEY);
  return note ? `\n\n${note}` : "";
}

export function clearRouteNote(context: Pick<RunBase, "db" | "id">): void {
  context.db.deleteState(context.id, ROUTE_NOTE_KEY);
}

// Evaluate refused the merge: Jev, then the elephant, picks among the routes whose cap is not spent.
export async function routeBlockedEvaluate(context: RunContext, elephant: Elephant, spec: Spec, report: EvaluateReport): Promise<"implement" | "plan" | "align"> {
  const evaluateReport = renderReport(report);
  const options = nonMergeOptions(new RunCaps(context.state));
  const { choice } = await decideNonMergeRoute(context, elephant, { evaluateReport, options });
  if (choice === "give_up") throw new GiveUpError("evaluate", report.summary);
  if (choice !== "rework") return applyReroute(context, choice, evaluateReport);
  const reworked = await reworkPhase(context, elephant, spec, evaluateReport);
  context.db.transaction(() => {
    new RunCaps(context.state).take("rework_rounds");
    context.state.completeStep("plan");
    writeTaskFile(context.dir, reworked);
  });
  return "implement";
}

// A re-plan returns the branch to the spec commit, a re-align to the commit the run started from. The rewind of
// completed_step and the spent cap are one transaction, so a death in between cannot spend a re-plan twice or lose it.
export async function applyReroute(context: RunContext, route: Reroute, reason: string): Promise<"plan" | "align"> {
  const rePlan = route === "re_plan";
  const commit = rePlan ? specCommit(context) : baseCommit(context);
  const note = rePlan ? replanNote(reason) : realignNote(context, reason);
  resetTo(context.git, commit, true);
  await restoreWorktree(context, "implement");
  context.db.transaction(() => {
    new RunCaps(context.state).take(rePlan ? "re_plans" : "re_aligns");
    context.state.set(ROUTE_NOTE_KEY, note);
    context.state.resetTasks();
    if (!rePlan) context.state.withdrawSpecApproval();
    context.state.completeStep(rePlan ? "align" : "baseline");
  });
  return rePlan ? "plan" : "align";
}

// Found by its message, so it is still found after Evaluate rebased the branch onto a newer main.
export function specCommit(context: RunContext): string {
  const found = git(context.git, ["log", "-1", "--format=%H", "-E", `--grep=^Spec for ${context.request.key}$`]).trim();
  if (!found) throw new GiveUpError("implement", `the branch holds no spec commit for ${context.request.key}`);
  return found;
}

// A conflict merge leaves the spec commit's parent at the old main, so once Evaluate synced with a newer main the base is where the branch meets it.
export function baseCommit(context: RunContext): string {
  const evaluatedBase = context.state.evaluateBase();
  if (evaluatedBase) return mergeBase(context.git, "HEAD", evaluatedBase);
  return git(context.git, ["rev-parse", `${specCommit(context)}^`]).trim();
}

function replanNote(reason: string): string {
  return `The task list you wrote before failed. The branch is back at the spec; write a new task list for the whole change.\nWhat failed:\n${reason}`;
}

function realignNote(context: RunContext, reason: string): string {
  const specPath = context.db.getRun(context.id)?.specPath;
  const earlier = specPath ? readSpec(context, specPath) : "";
  return `The spec you wrote before could not be built or checked. The branch is back at main; write the corrected spec to the same path.\nWhat failed:\n${reason}\n\nThe earlier spec:\n${earlier}`;
}

function readSpec(context: RunContext, specPath: string): string {
  try {
    return readFileSync(join(context.worktree, specPath), "utf8");
  } catch {
    return "(the earlier spec is no longer on the branch)";
  }
}
