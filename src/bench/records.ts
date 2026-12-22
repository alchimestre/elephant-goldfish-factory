import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { z } from "zod";

export const TASK_KINDS = ["implement", "plan-review", "code-review"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const runRecordSchema = z.strictObject({
  config: z.string(),
  task: z.string(),
  kind: z.enum(TASK_KINDS),
  rep: z.number().int().min(1),
  costUsd: z.number().min(0),
  capped: z.boolean(),
  maxTurns: z.number().int().min(0).optional(),
  longestMs: z.number().min(0).optional(),
  passed: z.boolean().optional(),
  defects: z.number().int().min(0).optional(),
  caught: z.number().int().min(0).optional(),
  raised: z.boolean().optional(),
});

export type RunRecord = z.infer<typeof runRecordSchema>;

export function readRecords(file: string): RunRecord[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  return lines.map((line) => runRecordSchema.parse(JSON.parse(line)));
}

export function appendRecord(file: string, record: RunRecord): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}
