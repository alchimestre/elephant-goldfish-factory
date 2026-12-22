import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dockerCliEnv } from "../container.ts";
import { MS_PER_MINUTE } from "../limits.ts";
import type { HardRecipe } from "./hard-recipes.ts";

const IMAGE_REPOSITORY = "ghcr.io/scaleapi/swe-bench_pro-v2";
const PLATFORM = ["--platform", "linux/amd64"];
const DOCKER_TIMEOUT_MINUTES = 50;
const DOCKER_TIMEOUT_MS = DOCKER_TIMEOUT_MINUTES * MS_PER_MINUTE;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const GRADER_MEMORY = "4g";
const GRADE_SCRIPT = "cd /app && { [ ! -s /patch.diff ] || git apply --binary /patch.diff; } && bash /tests/test.sh";

export interface TaskFiles {
  id: string;
  dir: string;
  logs: string;
}

// The factory mounts only its worktree at /work, so the task image gets a thin layer that finds its dependencies from there.
export function prepareImages(files: TaskFiles, task: string, recipe: HardRecipe): string {
  mustDocker(["pull", "--quiet", ...PLATFORM, taskImage(files)]);
  const history = join(files.logs, "image.git");
  rmSync(history, { recursive: true, force: true });
  const container = mustDocker(["create", ...PLATFORM, taskImage(files)]).trim();
  try {
    mustDocker(["cp", "--quiet", `${container}:/app/.git`, history]);
  } finally {
    mustDocker(["rm", container]);
  }
  const dockerfile = [`FROM ${taskImage(files)}`, ...recipe.dockerfile, ""].join("\n");
  mustDocker(["build", "--quiet", ...PLATFORM, "--tag", sandboxImage(task), "-"], dockerfile);
  return sandboxImage(task);
}

// The benchmark's own verifier on a pristine image: true when every hidden and existing test it lists passes.
export function grade(files: TaskFiles, patch: string, label: string): boolean {
  const patchFile = join(files.logs, `${label}.diff`);
  writeFileSync(patchFile, patch);
  const mounts = ["-v", `${join(files.dir, "tests")}:/tests:ro`, "-v", `${patchFile}:/patch.diff:ro`];
  const result = docker(["run", "--rm", ...PLATFORM, "--memory", GRADER_MEMORY, ...mounts, "--entrypoint", "bash", taskImage(files), "-c", GRADE_SCRIPT]);
  writeFileSync(join(files.logs, `${label}.log`), `${result.stdout}${result.stderr}`);
  return result.status === 0;
}

export function removeImages(files: TaskFiles, task: string): void {
  docker(["image", "rm", "--force", sandboxImage(task), taskImage(files)]);
}

const taskImage = (files: TaskFiles) => `${IMAGE_REPOSITORY}:${files.id}`;
const sandboxImage = (task: string) => `egf-hard:${task}`;

function docker(args: string[], input?: string) {
  return spawnSync("docker", args, { env: dockerCliEnv(process.env), input, encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES });
}

function mustDocker(args: string[], input?: string): string {
  const result = docker(args, input);
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr || result.error?.message}`);
  return result.stdout;
}
