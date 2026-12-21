import { isAbsolute } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { DEFAULT_DIFF_CAP_LINES, DEFAULT_RUN_BUDGET_USD, DEFAULT_SPEC_DIR } from "./limits.ts";

const nonEmpty = z.string().min(1);

export const relativePath = nonEmpty.refine(
  (path) => !isAbsolute(path) && !path.split("/").includes(".."),
  "must be a path inside the repository",
);

export const factoryConfigSchema = z.strictObject({
  tracker_project: nonEmpty,
  test_command: nonEmpty,
  sandbox_image: nonEmpty,
  test_globs: z.array(nonEmpty).min(1),
  install_command: nonEmpty.optional(),
  manifest_paths: z.array(relativePath).default([]),
  lockfile_paths: z.array(relativePath).default([]),
  lint_command: nonEmpty.optional(),
  typecheck_command: nonEmpty.optional(),
  align_gate: z.boolean().default(false),
  spec_dir: relativePath.default(DEFAULT_SPEC_DIR),
  protected_paths: z.array(relativePath).default([]),
  diff_cap_lines: z.number().int().positive().default(DEFAULT_DIFF_CAP_LINES),
  run_budget_usd: z.number().positive().default(DEFAULT_RUN_BUDGET_USD),
  paused: z.boolean().default(false),
});

export type FactoryConfig = z.infer<typeof factoryConfigSchema>;

export const CONFIG_PATH = ".factory/config.yaml";

export function parseFactoryConfig(text: string): FactoryConfig {
  const result = factoryConfigSchema.safeParse(parse(text));
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
  throw new Error(`invalid ${CONFIG_PATH}:\n${problems.join("\n")}`);
}
