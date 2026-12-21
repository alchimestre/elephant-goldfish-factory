import { matchesGlob } from "node:path";
import { z } from "zod";
import { relativePath } from "../config.ts";
import { acceptanceIdsIn, ALWAYS_PROTECTED_PATH, extractJsonBlock, isUnderPath, taskSchema } from "../tasks.ts";
import { HIDDEN_TESTS_DIR } from "./limits.ts";

const text = z.string().trim().min(1);
const acceptanceId = z.string().regex(/^AC-\d+$/);
const fileSchema = z.strictObject({ path: relativePath, content: z.string() });

export const implementerDraftSchema = z.strictObject({
  title: text,
  spec: text,
  files: z.array(relativePath).min(1),
  acceptance: z.array(acceptanceId).min(1),
  tests: z.array(relativePath).min(1),
  hidden_tests: z.array(fileSchema).min(1),
  expected_checks: z.array(text).min(1),
});

export const planReviewDraftSchema = z.strictObject({
  title: text,
  spec: text,
  task_list: z.array(taskSchema).min(1),
  seeded_defects: z.array(z.strictObject({ task: z.number().int().min(1), description: text })),
});

export const codeReviewDraftSchema = z.strictObject({
  title: text,
  spec: text,
  acceptance: z.array(acceptanceId).min(1),
  files: z.array(fileSchema).min(1),
  seeded_defects: z.array(z.strictObject({ check: acceptanceId, description: text })),
});

export const rubricSchema = z.strictObject({ implementer: text, plan_review: text, code_review: text });

export type ImplementerDraft = z.infer<typeof implementerDraftSchema>;
export type PlanReviewDraft = z.infer<typeof planReviewDraftSchema>;
export type CodeReviewDraft = z.infer<typeof codeReviewDraftSchema>;
export type Rubric = z.infer<typeof rubricSchema>;

export function parseImplementerBatch(reply: string, count: number, testGlobs: readonly string[]): ImplementerDraft[] {
  const items = parseItems(reply, count, implementerDraftSchema);
  items.forEach((item, index) => problemsOfImplementer(item, testGlobs).forEach((problem) => fail(index, problem)));
  return items;
}

export function parsePlanReviewBatch(reply: string, count: number, clean: boolean): PlanReviewDraft[] {
  const items = parseItems(reply, count, planReviewDraftSchema);
  items.forEach((item, index) => problemsOfPlanReview(item, clean).forEach((problem) => fail(index, problem)));
  return items;
}

export function parseCodeReviewBatch(reply: string, count: number, clean: boolean): CodeReviewDraft[] {
  const items = parseItems(reply, count, codeReviewDraftSchema);
  items.forEach((item, index) => problemsOfCodeReview(item, clean).forEach((problem) => fail(index, problem)));
  return items;
}

export function parseRubric(reply: string): Rubric {
  const parsed = rubricSchema.safeParse(extractJsonBlock(reply));
  if (!parsed.success) throw new Error(`the rubric does not match the schema:\n${issueLines(parsed.error)}`);
  return parsed.data;
}

function fail(index: number, problem: string): never {
  throw new Error(`item ${index + 1}: ${problem}`);
}

function issueLines(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n");
}

function parseItems<T>(reply: string, count: number, schema: z.ZodType<T>): T[] {
  const parsed = z.strictObject({ items: z.array(schema).length(count) }).safeParse(extractJsonBlock(reply));
  if (!parsed.success) throw new Error(`the reply does not match the schema (it needs exactly ${count} items):\n${issueLines(parsed.error)}`);
  return parsed.data.items;
}

function problemsOfImplementer(item: ImplementerDraft, testGlobs: readonly string[]): string[] {
  const specIds = acceptanceIdsIn(item.spec);
  const problems = [
    ...item.acceptance.filter((id) => !specIds.has(id)).map((id) => `acceptance ${id} is not in the spec`),
    ...[...specIds].filter((id) => !item.acceptance.includes(id)).map((id) => `spec check ${id} is not in acceptance`),
    ...item.tests.filter((test) => !item.files.includes(test)).map((test) => `test ${test} is not in files`),
    ...item.tests.filter((test) => !testGlobs.some((glob) => matchesGlob(test, glob))).map((test) => `test ${test} matches no test glob`),
    ...item.files.filter((file) => isUnderPath(file, ALWAYS_PROTECTED_PATH) || isUnderPath(file, HIDDEN_TESTS_DIR)).map((file) => `files lists protected path ${file}`),
    ...item.hidden_tests.filter((test) => !hiddenTestPathOk(test.path, testGlobs)).map((test) => `hidden test ${test.path} must sit under ${HIDDEN_TESTS_DIR} and match a test glob`),
  ];
  if (specIds.size === 0) problems.push("the spec holds no acceptance check (AC-1, AC-2, ...)");
  if (hasDuplicates(item.hidden_tests.map((test) => test.path))) problems.push("hidden test paths repeat");
  return problems;
}

function hiddenTestPathOk(path: string, testGlobs: readonly string[]): boolean {
  return isUnderPath(path, HIDDEN_TESTS_DIR) && testGlobs.some((glob) => matchesGlob(path, glob));
}

function problemsOfPlanReview(item: PlanReviewDraft, clean: boolean): string[] {
  const specIds = acceptanceIdsIn(item.spec);
  const problems = seededProblems(item.seeded_defects.length, clean);
  if (specIds.size === 0) problems.push("the spec holds no acceptance check (AC-1, AC-2, ...)");
  item.task_list.forEach((task, index) => {
    task.acceptance.filter((id) => !specIds.has(id)).forEach((id) => problems.push(`task ${index + 1} names ${id}, which the spec does not define`));
    task.tests.filter((test) => !task.files.includes(test)).forEach((test) => problems.push(`task ${index + 1} lists test ${test} outside its files`));
  });
  const seededTasks = item.seeded_defects.map((defect) => defect.task);
  if (seededTasks.some((task) => task > item.task_list.length)) problems.push("a seeded defect names a task the list does not have");
  if (hasDuplicates(seededTasks)) problems.push("two seeded defects sit on the same task; put each on its own task");
  return problems;
}

function problemsOfCodeReview(item: CodeReviewDraft, clean: boolean): string[] {
  const specIds = acceptanceIdsIn(item.spec);
  const problems = seededProblems(item.seeded_defects.length, clean);
  problems.push(...item.acceptance.filter((id) => !specIds.has(id)).map((id) => `acceptance ${id} is not in the spec`));
  problems.push(...item.files.filter((file) => isUnderPath(file.path, ALWAYS_PROTECTED_PATH)).map((file) => `files lists protected path ${file.path}`));
  const seededChecks = item.seeded_defects.map((defect) => defect.check);
  problems.push(...seededChecks.filter((id) => !item.acceptance.includes(id)).map((id) => `seeded defect names ${id}, which is not in acceptance`));
  if (hasDuplicates(seededChecks)) problems.push("two seeded defects name the same check; give each its own");
  return problems;
}

function seededProblems(defectCount: number, clean: boolean): string[] {
  if (clean && defectCount > 0) return ["a clean item must have no seeded defects"];
  if (!clean && defectCount === 0) return ["a defective item needs at least one seeded defect"];
  return [];
}

function hasDuplicates(values: readonly unknown[]): boolean {
  return new Set(values).size !== values.length;
}
