import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import { recordTurn, type Elephant, type RunContext, type Spec } from "../context.ts";
import { GiveUpError } from "../errors.ts";
import type { PlanFinding } from "../decision-hooks.ts";
import { ELEPHANT_TURN_TIMEOUT_MS, PLAN_REPLY_ATTEMPTS, PLAN_REVIEW_ROUNDS } from "../limits.ts";
import { log } from "../log.ts";
import { blockingFindings, describeFindings } from "../plan-review.ts";
import { loadRole } from "../roles.ts";
import { parseTaskList, taskListSchema, type Task, type TaskList, type TaskListContext } from "../tasks.ts";
import { fillTemplate, JSON_INDENT } from "../text.ts";

export const TASK_LIST_FILE = "tasks.json";

export function readTaskList(runDir: string): Task[] {
  return taskListSchema.parse(JSON.parse(readFileSync(join(runDir, TASK_LIST_FILE), "utf8"))).tasks;
}

export async function planPhase(context: RunContext, elephant: Elephant, spec: Spec): Promise<Task[]> {
  const draftPrompt = fillTemplate(loadRole("elephant-plan"), { test_globs: context.config.test_globs.join(", ") });
  let { tasks } = await requestTaskList(context, elephant, spec, draftPrompt);
  let blocking: PlanFinding[] = [];
  for (let round = 1; round <= PLAN_REVIEW_ROUNDS; round += 1) {
    blocking = await blockingFindings(context, elephant, spec, tasks, round);
    if (blocking.length === 0) return tasks;
    if (round < PLAN_REVIEW_ROUNDS) {
      const fixPrompt = fillTemplate(loadRole("elephant-plan-fix"), { findings: describeFindings(tasks, blocking) });
      ({ tasks } = await requestTaskList(context, elephant, spec, fixPrompt));
    }
  }
  throw new GiveUpError("plan", `blocking review findings remain after ${PLAN_REVIEW_ROUNDS} reviews:\n${describeFindings(tasks, blocking)}`);
}

async function requestTaskList(context: RunContext, elephant: Elephant, spec: Spec, firstPrompt: string): Promise<TaskList> {
  let prompt = firstPrompt;
  let lastProblem = "";
  for (let attempt = 1; attempt <= PLAN_REPLY_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "plan");
    const turn = await elephant.send(prompt, { timeoutMs: ELEPHANT_TURN_TIMEOUT_MS });
    recordTurn(context, { phase: "plan", role: "elephant", pin: context.models.elephant, attempt }, turn);
    if (turn.status !== "ok") throw new GiveUpError("plan", `the elephant turn ${turn.status}: ${turn.detail ?? ""}`);
    const parsed = tryParse(turn.summary, taskListContext(context, spec));
    if ("problem" in parsed) {
      lastProblem = parsed.problem;
      log(`task list rejected: ${lastProblem}`);
      prompt = `Your task list was rejected:\n${lastProblem}\n\nReply again with the corrected task list in one fenced json block.`;
      continue;
    }
    assertEstimateWithinCap(parsed.diffEstimateLines, context.config.diff_cap_lines);
    writeFileSync(join(context.dir, TASK_LIST_FILE), JSON.stringify({ diff_estimate_lines: parsed.diffEstimateLines, tasks: parsed.tasks }, null, JSON_INDENT));
    return parsed;
  }
  throw new GiveUpError("plan", `no valid task list after ${PLAN_REPLY_ATTEMPTS} replies: ${lastProblem}`);
}

function tryParse(reply: string, context: TaskListContext): TaskList | { problem: string } {
  try {
    return parseTaskList(reply, context);
  } catch (error) {
    return { problem: (error as Error).message };
  }
}

function assertEstimateWithinCap(estimate: number, cap: number): void {
  if (estimate > cap) throw new GiveUpError("plan", `the plan estimates ${estimate} changed code lines, over the cap of ${cap}; split the request`);
}

function taskListContext(context: RunContext, spec: Spec): TaskListContext {
  return {
    specAcceptanceIds: spec.acceptanceIds,
    testGlobs: context.config.test_globs,
    protectedPaths: [...context.config.protected_paths, spec.path],
  };
}
