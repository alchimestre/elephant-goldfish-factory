import { matchesGlob } from "node:path";
import { z } from "zod";
import { relativePath } from "./config.ts";

export const ALWAYS_PROTECTED_PATH = ".factory/";
const ACCEPTANCE_ID = /^AC-\d+$/;
const ACCEPTANCE_ID_IN_TEXT = /\bAC-\d+\b/g;
const JSON_FENCE = /```json\s*\n([\s\S]*?)```/g;

export const taskSchema = z.strictObject({
  title: z.string().min(1),
  files: z.array(relativePath).min(1),
  acceptance: z.array(z.string().regex(ACCEPTANCE_ID)).min(1),
  tests: z.array(relativePath).min(1),
});

export const taskListSchema = z.strictObject({
  diff_estimate_lines: z.number().int().positive(),
  tasks: z.array(taskSchema).min(1),
});

export type Task = z.infer<typeof taskSchema>;

export interface TaskList {
  tasks: Task[];
  diffEstimateLines: number;
}

export interface TaskListContext {
  specAcceptanceIds: ReadonlySet<string>;
  testGlobs: readonly string[];
  protectedPaths: readonly string[];
  // Rework tasks fix findings; they need not cover every acceptance check again.
  skipCoverage?: boolean;
}

export function acceptanceIdsIn(specText: string): Set<string> {
  return new Set(specText.match(ACCEPTANCE_ID_IN_TEXT) ?? []);
}

export function extractJsonBlock(reply: string): unknown {
  const blocks = [...reply.matchAll(JSON_FENCE)];
  const last = blocks.at(-1);
  if (!last) throw new Error("the reply holds no fenced json block");
  try {
    return JSON.parse(last[1]!);
  } catch (error) {
    throw new Error(`the fenced json block is not valid JSON: ${(error as Error).message}`);
  }
}

export function parseTaskList(reply: string, context: TaskListContext): TaskList {
  const parsed = taskListSchema.safeParse(extractJsonBlock(reply));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`the task list does not match the schema:\n${problems.join("\n")}`);
  }
  const { tasks, diff_estimate_lines } = parsed.data;
  tasks.forEach((task, index) => checkTask(task, index + 1, context));
  if (!context.skipCoverage) checkCoverage(tasks, context.specAcceptanceIds);
  return { tasks, diffEstimateLines: diff_estimate_lines };
}

function checkTask(task: Task, number: number, context: TaskListContext): void {
  const label = `task ${number}`;
  for (const id of task.acceptance) {
    if (!context.specAcceptanceIds.has(id)) throw new Error(`${label} names ${id}, which the spec does not define`);
  }
  for (const test of task.tests) {
    if (!task.files.includes(test)) throw new Error(`${label} lists test ${test} outside its files`);
    if (!context.testGlobs.some((glob) => matchesGlob(test, glob))) throw new Error(`${label} test ${test} matches no test glob`);
  }
  const protectedPrefixes = [ALWAYS_PROTECTED_PATH, ...context.protectedPaths];
  for (const file of task.files) {
    if (protectedPrefixes.some((prefix) => isUnderPath(file, prefix))) throw new Error(`${label} lists protected path ${file}`);
  }
}

function checkCoverage(tasks: Task[], specIds: ReadonlySet<string>): void {
  const covered = new Set(tasks.flatMap((task) => task.acceptance));
  const missing = [...specIds].filter((id) => !covered.has(id));
  if (missing.length > 0) throw new Error(`no task covers ${missing.join(", ")}`);
}

export function isUnderPath(file: string, protectedPath: string): boolean {
  const prefix = protectedPath.endsWith("/") ? protectedPath : `${protectedPath}/`;
  return file === protectedPath || file.startsWith(prefix);
}
