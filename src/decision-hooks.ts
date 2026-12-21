import type { Elephant, RunContext } from "./context.ts";
import { decide, type Decision } from "./decide.ts";
import type { OptionOf } from "./decision-points.ts";
import type { Task } from "./tasks.ts";

export type TaskFailureOption = OptionOf<"task_failure">;
export type NonMergeRouteOption = OptionOf<"non_merge_route">;

export function decideAlignGo(context: RunContext, elephant: Elephant, specText: string): Promise<Decision<OptionOf<"align_go">>> {
  return decide(context, elephant, { point: "align_go", phase: "align", state: specText });
}

export interface PlanFinding {
  finding: string;
  task: Task;
}

// Called by the plan review step once it exists, once per finding.
export function decidePlanFinding(context: RunContext, elephant: Elephant, input: PlanFinding): Promise<Decision<OptionOf<"plan_finding">>> {
  const state = `TASK: ${describeTask(input.task)}\n\nFINDING (plan reviewer): ${input.finding}`;
  return decide(context, elephant, { point: "plan_finding", phase: "plan", state });
}

export interface TaskFailure {
  ladderPosition: string;
  task: Task;
  failureTail: string;
  options: readonly TaskFailureOption[];
}

export function decideTaskFailure(context: RunContext, elephant: Elephant, input: TaskFailure): Promise<Decision<TaskFailureOption>> {
  const state = `LADDER POSITION: ${input.ladderPosition}\n\nTASK: ${describeTask(input.task)}\n\nFAILURE OUTPUT (tail):\n${input.failureTail}`;
  return decide(context, elephant, { point: "task_failure", phase: "implement", state, options: input.options });
}

export interface NonMerge {
  evaluateReport: string;
  options: readonly NonMergeRouteOption[];
}

// Called by Evaluate when code refuses the merge; `options` leaves out every route whose cap is spent.
export function decideNonMergeRoute(context: RunContext, elephant: Elephant, input: NonMerge): Promise<Decision<NonMergeRouteOption>> {
  return decide(context, elephant, { point: "non_merge_route", phase: "merge", state: input.evaluateReport, options: input.options });
}

function describeTask(task: Task): string {
  return `${task.title}\nFiles: ${task.files.join(", ")}\nAcceptance checks: ${task.acceptance.join(", ")}\nTests: ${task.tests.join(", ")}`;
}
