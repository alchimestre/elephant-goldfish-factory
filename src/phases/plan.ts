import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertWithinBudget } from "../budget.ts";
import { recordTurn, type Elephant, type RunContext, type Spec } from "../context.ts";
import { GiveUpError } from "../errors.ts";
import { ELEPHANT_TURN_TIMEOUT_MS, PLAN_REPLY_ATTEMPTS } from "../limits.ts";
import { log } from "../log.ts";
import { loadRole } from "../roles.ts";
import { parseTaskList, type Task } from "../tasks.ts";
import { fillTemplate } from "../text.ts";

export const TASK_LIST_FILE = "tasks.json";

export async function planPhase(context: RunContext, elephant: Elephant, spec: Spec): Promise<Task[]> {
  let prompt = fillTemplate(loadRole("elephant-plan"), { test_globs: context.config.test_globs.join(", ") });
  let lastProblem = "";
  for (let attempt = 1; attempt <= PLAN_REPLY_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "plan");
    const turn = await elephant.send(prompt, { timeoutMs: ELEPHANT_TURN_TIMEOUT_MS });
    recordTurn(context, { phase: "plan", role: "elephant", pin: context.models.elephant, attempt }, turn);
    if (turn.status !== "ok") throw new GiveUpError("plan", `the elephant turn ${turn.status}: ${turn.detail ?? ""}`);
    try {
      const tasks = parseTaskList(turn.summary, taskListContext(context, spec));
      writeFileSync(join(context.dir, TASK_LIST_FILE), JSON.stringify({ tasks }, null, 2));
      return tasks;
    } catch (error) {
      lastProblem = (error as Error).message;
      log(`task list rejected: ${lastProblem}`);
      prompt = `Your task list was rejected:\n${lastProblem}\n\nReply again with the corrected task list in one fenced json block.`;
    }
  }
  throw new GiveUpError("plan", `no valid task list after ${PLAN_REPLY_ATTEMPTS} replies: ${lastProblem}`);
}

function taskListContext(context: RunContext, spec: Spec) {
  return {
    specAcceptanceIds: spec.acceptanceIds,
    testGlobs: context.config.test_globs,
    protectedPaths: [...context.config.protected_paths, spec.path],
  };
}
