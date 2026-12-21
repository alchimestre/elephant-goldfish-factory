import { readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { codeReviewDraftSchema, implementerDraftSchema, planReviewDraftSchema, rubricSchema } from "./draft-parse.ts";
import { TASK_SET_FILE } from "./limits.ts";

const id = z.string().min(1);
const HEADER = "# Review every task. To approve the set, change `approved` to true and commit; an approved set is frozen.\n";

export const taskSetSchema = z.strictObject({
  version: z.number().int().min(1),
  approved: z.boolean(),
  fixture: z.strictObject({ repo: z.string().min(1), commit: z.string().min(1) }),
  rubric: rubricSchema,
  implementer_tasks: z.array(implementerDraftSchema.extend({ id })),
  plan_review_tasks: z.array(planReviewDraftSchema.extend({ id })),
  code_review_tasks: z.array(codeReviewDraftSchema.extend({ id })),
});

export type TaskSet = z.infer<typeof taskSetSchema>;
export type ImplementerTask = TaskSet["implementer_tasks"][number];
export type PlanReviewTask = TaskSet["plan_review_tasks"][number];
export type CodeReviewTask = TaskSet["code_review_tasks"][number];

export function readTaskSet(file: string = TASK_SET_FILE): TaskSet {
  return taskSetSchema.parse(parse(readFileSync(file, "utf8")));
}

export function writeTaskSet(set: TaskSet, file: string = TASK_SET_FILE): void {
  writeFileSync(file, HEADER + stringify(set, { lineWidth: 0 }));
}

export function assertApproved(set: TaskSet): void {
  if (!set.approved) throw new Error("the bench task set is not approved: review bench/task-set.yaml, then set approved: true");
}

export function summarizeTaskSet(set: TaskSet): string[] {
  return [
    ...set.implementer_tasks.map((task) => `${task.id}: ${task.title} (${task.expected_checks.length} expected checks)`),
    ...set.plan_review_tasks.map((task) => `${task.id}: ${task.title} (${seededLabel(task.seeded_defects.length)})`),
    ...set.code_review_tasks.map((task) => `${task.id}: ${task.title} (${seededLabel(task.seeded_defects.length)})`),
  ];
}

function seededLabel(defects: number): string {
  return defects === 0 ? "clean" : `${defects} seeded`;
}
