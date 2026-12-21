import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { assertWithinBudget } from "./budget.ts";
import { recordTurn, type Elephant, type RunContext, type Spec } from "./context.ts";
import { decidePlanFinding, type PlanFinding } from "./decision-hooks.ts";
import { GiveUpError } from "./errors.ts";
import { headSha, restoringHead } from "./git.ts";
import type { HarnessEvent } from "./harness/harness.ts";
import { REVIEWER_ATTEMPTS, REVIEWER_TIMEOUT_MS } from "./limits.ts";
import { log } from "./log.ts";
import { loadRole, roleFilePath } from "./roles.ts";
import { extractJsonBlock, type Task } from "./tasks.ts";
import { fillTemplate, JSON_INDENT } from "./text.ts";

const findingsSchema = z.strictObject({
  findings: z.array(z.strictObject({ task: z.number().int().min(1), finding: z.string().trim().min(1) })),
});

export type ReviewFinding = z.infer<typeof findingsSchema>["findings"][number];

export function parseFindings(reply: string, taskCount: number): ReviewFinding[] {
  const parsed = findingsSchema.safeParse(extractJsonBlock(reply));
  if (!parsed.success) throw new Error(`the findings do not match the schema: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  const outOfRange = parsed.data.findings.filter((finding) => finding.task > taskCount);
  if (outOfRange.length > 0) throw new Error(`a finding names task ${outOfRange[0]!.task}, but the task list has ${taskCount} tasks`);
  return parsed.data.findings;
}

export async function blockingFindings(context: RunContext, elephant: Elephant, spec: Spec, tasks: Task[], round: number): Promise<PlanFinding[]> {
  const findings = await reviewTaskList(context, spec, tasks, round);
  const blocking: PlanFinding[] = [];
  for (const { task, finding } of findings) {
    const decision = await decidePlanFinding(context, elephant, { finding, task: tasks[task - 1]! });
    log(`plan finding on task ${task}: ${decision.choice} (${decision.source}): ${finding}`);
    if (decision.choice === "blocking") blocking.push({ finding, task: tasks[task - 1]! });
  }
  return blocking;
}

export function describeFindings(tasks: Task[], blocking: PlanFinding[]): string {
  return blocking.map(({ finding, task }) => `- task ${tasks.indexOf(task) + 1} (${task.title}): ${finding}`).join("\n");
}

async function reviewTaskList(context: RunContext, spec: Spec, tasks: Task[], round: number): Promise<ReviewFinding[]> {
  const prompt = fillTemplate(loadRole("plan-reviewer-task"), {
    spec_path: spec.path,
    acceptance_ids: [...spec.acceptanceIds].join(", "),
    task_list: JSON.stringify({ tasks }, null, JSON_INDENT),
  });
  let failure = "";
  for (let attempt = 1; attempt <= REVIEWER_ATTEMPTS; attempt += 1) {
    assertWithinBudget(context.db, context.id, context.config.run_budget_usd, "plan");
    const outcome = await reviewAttempt(context, prompt, tasks.length, round, attempt);
    if ("findings" in outcome) return outcome.findings;
    failure = outcome.failure;
    log(`plan review ${round} attempt ${attempt} failed: ${failure}`);
  }
  throw new GiveUpError("plan", `the plan reviewer gave no usable findings after ${REVIEWER_ATTEMPTS} attempts: ${failure}`);
}

async function reviewAttempt(context: RunContext, prompt: string, taskCount: number, round: number, attempt: number): Promise<{ findings: ReviewFinding[] } | { failure: string }> {
  const pin = context.models.plan_reviewer;
  const head = headSha(context.git);
  const session = context.harnesses.planReviewer.start({ worktree: context.worktree, pin, token: context.env.anthropicToken, roleFile: roleFilePath("plan-reviewer") });
  const eventLog = join(context.dir, `plan-review-${round}-${attempt}.jsonl`);
  const onEvent = (event: HarnessEvent) => appendFileSync(eventLog, `${JSON.stringify(event)}\n`);
  const turn = await restoringHead(context.git, head, async () => {
    const reply = await session.send(prompt, { timeoutMs: REVIEWER_TIMEOUT_MS, onEvent });
    await session.close();
    return reply;
  });
  recordTurn(context, { phase: "plan", role: "plan-reviewer", pin, attempt }, turn);
  if (turn.status !== "ok") return { failure: `the session ${turn.status}: ${turn.detail ?? ""}` };
  try {
    return { findings: parseFindings(turn.summary, taskCount) };
  } catch (error) {
    return { failure: (error as Error).message };
  }
}
