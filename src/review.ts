import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { relativePath } from "./config.ts";
import { extractJsonBlock } from "./tasks.ts";

const LOCATION = /(?<file>[^\s,:()]+):(?<line>\d+)(?:-\d+)?/g;

const verdictSchema = z.strictObject({
  checks: z.array(
    z.strictObject({
      id: z.string(),
      met: z.boolean(),
      evidence: z.string().optional(),
      note: z.string().optional(),
    }),
  ),
});

export type CheckVerdict = z.infer<typeof verdictSchema>["checks"][number];

export function parseVerdict(reply: string, requiredIds: readonly string[], worktree: string): CheckVerdict[] {
  const parsed = verdictSchema.safeParse(extractJsonBlock(reply));
  if (!parsed.success) throw new Error(`the verdict does not match the schema: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  const { checks } = parsed.data;
  const answered = checks.map((check) => check.id);
  const unexpected = answered.filter((id, index) => !requiredIds.includes(id) || answered.indexOf(id) !== index);
  const missing = requiredIds.filter((id) => !answered.includes(id));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(`the verdict must hold exactly one entry per check ${requiredIds.join(", ")}; unexpected or repeated: ${unexpected.join(", ") || "none"}; missing: ${missing.join(", ") || "none"}`);
  }
  checks.forEach((check) => (check.met ? assertEvidence(check, worktree) : assertNote(check)));
  return checks;
}

function assertNote(check: CheckVerdict): void {
  if (!check.note?.trim()) throw new Error(`${check.id} is marked unmet without a note saying why`);
}

function assertEvidence(check: CheckVerdict, worktree: string): void {
  const locations = [...(check.evidence ?? "").matchAll(LOCATION)];
  if (locations.length === 0) throw new Error(`${check.id} is marked met without a file:line location in its evidence`);
  for (const [location, file, line] of locations.map((match) => [match[0], match.groups!.file!, match.groups!.line!] as const)) {
    const problem = evidenceProblem(file, Number(line), worktree);
    if (problem) throw new Error(`${check.id} is marked met with evidence "${location}": ${problem}; give file:line locations that exist in the repository`);
  }
}

function evidenceProblem(file: string, line: number, worktree: string): string | undefined {
  if (!relativePath.safeParse(file).success) return "not a repository-relative path";
  try {
    const path = join(worktree, file);
    if (!lstatSync(path).isFile()) return "not a regular file";
    if (!realpathSync(path).startsWith(`${realpathSync(worktree)}${sep}`)) return "outside the repository";
    const lines = readFileSync(path, "utf8").split("\n").length;
    return line >= 1 && line <= lines ? undefined : `the file has ${lines} lines`;
  } catch {
    return "the file does not exist";
  }
}
