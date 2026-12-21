import type { Elephant, RunContext, Spec } from "../context.ts";
import { loadRole } from "../roles.ts";
import type { Task } from "../tasks.ts";
import { fillTemplate } from "../text.ts";
import { readTaskFile, requestTaskList } from "./plan.ts";

// The elephant turns the Evaluate report into tasks, appended to the task list; Implement then runs the new ones.
export async function reworkPhase(context: RunContext, elephant: Elephant, spec: Spec, evaluateReport: string): Promise<Task[]> {
  const prompt = fillTemplate(loadRole("elephant-rework"), { test_globs: context.config.test_globs.join(", "), findings: evaluateReport });
  const merged = await requestTaskList(context, elephant, spec, prompt, readTaskFile(context.dir));
  return merged.tasks;
}
