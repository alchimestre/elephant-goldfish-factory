import { z } from "zod";
import type { FactoryConfig } from "../config.ts";
import type { FactoryEnv } from "../env.ts";
import { log } from "../log.ts";
import { TrackerApi } from "./api.ts";

export const NEEDS_HUMAN_COLUMN = "Needs human";
export const SPEC_REVIEW_COLUMN = "Spec review";

const projectColumnsSchema = z.object({ columns: z.array(z.object({ name: z.string() })) });

export function requiredColumns(config: Pick<FactoryConfig, "align_gate">): string[] {
  return config.align_gate ? [NEEDS_HUMAN_COLUMN, SPEC_REVIEW_COLUMN] : [NEEDS_HUMAN_COLUMN];
}

export function missingColumns(present: readonly string[], config: Pick<FactoryConfig, "align_gate">): string[] {
  return requiredColumns(config).filter((name) => !present.includes(name));
}

export async function assertTrackerColumns(env: FactoryEnv, config: Pick<FactoryConfig, "align_gate" | "tracker_project">): Promise<void> {
  if (!env.planUrl || !env.planApiKey) {
    log("tracker not configured; the column check is skipped");
    return;
  }
  const project = projectColumnsSchema.parse(await new TrackerApi(env.planUrl, env.planApiKey).get(`/projects/${config.tracker_project}`));
  const missing = missingColumns(project.columns.map((column) => column.name), config);
  if (missing.length > 0) throw new Error(`tracker project ${config.tracker_project} has no column named ${missing.join(", ")}`);
}
