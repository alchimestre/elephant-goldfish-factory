import type { Elephant, RunContext, Spec } from "../context.ts";
import { loadRole } from "../roles.ts";
import type { TaskList } from "../tasks.ts";
import { fillTemplate } from "../text.ts";
import { readTaskFile, requestTaskList } from "./plan.ts";

// The elephant turns the Evaluate report into tasks, appended to the task list; Implement then runs the new ones.
// The merged list is returned, not written: the caller writes it together with the spent cap.
export function reworkPhase(context: RunContext, elephant: Elephant, spec: Spec, evaluateReport: string): Promise<TaskList> {
  const prompt = fillTemplate(loadRole("elephant-rework"), { test_globs: context.config.test_globs.join(", "), findings: evaluateReport });
  return requestTaskList(context, elephant, spec, prompt, readTaskFile(context.dir));
}
