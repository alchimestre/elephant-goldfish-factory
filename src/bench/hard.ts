import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { CONFIG_PATH } from "../config.ts";
import type { FactoryEnv } from "../env.ts";
import { git, headSha, type GitContext } from "../git.ts";
import { MS_PER_MINUTE } from "../limits.ts";
import { log } from "../log.ts";
import { REPO_ROOT } from "../paths.ts";
import { executeRun, type RunResult } from "../run.ts";
import { grade, prepareImages, removeImages, type TaskFiles } from "./hard-docker.ts";
import { recipeFor } from "./hard-recipes.ts";

const SOURCE_URL = "https://github.com/scaleapi/SWE-bench_Pro-os";
const SOURCE_COMMIT = "66f92766bba642462d4bbe5479e83f91f9211862";
const HARD_LIST = "v2/hard51_ids.txt";
const NO_SSH = "false";
const SHORT_HASH_LENGTH = 8;
const TASK_ID = /^instance_(.+?)__(.+?)-([0-9a-f]{40})/;
const DESCRIPTION = /<pr_description>\n([\s\S]*?)\n<\/pr_description>/;
const TITLE_LABEL = /^[#*\s]*(?:issue\s+)?(?:title\b)?[\s:*]*/i;

export interface HardResult {
  task: string;
  status: RunResult["status"] | "crashed";
  resolved: boolean | undefined;
  costUsd: number | undefined;
  minutes: number;
  runId: string | undefined;
  message: string | undefined;
  factoryCommit: string;
}

export async function runHardTasks(env: FactoryEnv, prefixes: string[]): Promise<HardResult[]> {
  const home = hardHome(env);
  const ids = selectTasks(checkoutSource(home), prefixes);
  const results: HardResult[] = [];
  for (const id of ids) {
    const result = await runHardTask(env, home, id);
    appendFileSync(join(home, "results.jsonl"), `${JSON.stringify(result)}\n`);
    results.push(result);
  }
  return results;
}

// Under the operator's home, which every session is denied: the task files hold the hidden tests and the reference patch.
function hardHome(env: FactoryEnv): string {
  const home = join(env.home, "hard-bench");
  for (const dir of ["keys", "requests", "targets"]) mkdirSync(join(home, dir), { recursive: true });
  for (const dir of ["pi-agent", "pylibs"]) cpSync(join(env.home, dir), join(home, dir), { recursive: true });
  return home;
}

function checkoutSource(home: string): string {
  const dir = join(home, "source");
  if (!existsSync(dir)) git({ cwd: home, sshCommand: NO_SSH }, ["clone", "--quiet", "--filter=blob:none", "--no-checkout", SOURCE_URL, dir], { network: true });
  const source = { cwd: dir, sshCommand: NO_SSH };
  git(source, ["sparse-checkout", "set", "--no-cone", HARD_LIST], { network: true });
  git(source, ["checkout", "--quiet", SOURCE_COMMIT], { network: true });
  return dir;
}

function selectTasks(source: string, prefixes: string[]): string[] {
  const all = readFileSync(join(source, HARD_LIST), "utf8").split("\n").filter(Boolean);
  if (prefixes.length === 0) throw new Error(`name the tasks to run, by short name:\n${all.map(shortName).join("\n")}`);
  return prefixes.map((prefix) => {
    const matches = all.filter((id) => shortName(id).startsWith(prefix));
    if (matches.length !== 1) throw new Error(`${prefix} matches ${matches.length} hard tasks, not one`);
    return matches[0]!;
  });
}

export function shortName(id: string): string {
  const [, , repository, commit] = TASK_ID.exec(id) ?? [];
  if (!repository || !commit) throw new Error(`unexpected task id ${id}`);
  return `${repository}-${commit.slice(0, SHORT_HASH_LENGTH)}`;
}

async function runHardTask(env: FactoryEnv, home: string, id: string): Promise<HardResult> {
  const task = shortName(id);
  const files = taskFiles(home, id);
  try {
    log(`${task}: preparing the image and checking the grader`);
    const sandboxImage = prepareImages(files, task, recipeFor(id));
    if (!grade(files, readFileSync(join(files.dir, "solution", "gold_patch.diff"), "utf8"), "reference")) throw new Error(`${task}: the reference patch fails its own tests here`);
    if (grade(files, "", "empty")) throw new Error(`${task}: an empty patch passes`);
    const target = seedTarget(home, task, files, sandboxImage, id);
    return await runAndGrade(env, home, { task, files, target });
  } finally {
    removeImages(files, task);
  }
}

function taskFiles(home: string, id: string): TaskFiles {
  const source = { cwd: join(home, "source"), sshCommand: NO_SSH };
  git(source, ["sparse-checkout", "add", `v2/tasks/${id}`], { network: true });
  const logs = join(home, "grades", shortName(id));
  mkdirSync(logs, { recursive: true });
  return { id, dir: join(source.cwd, "v2", "tasks", id), logs };
}

interface Target {
  repoUrl: string;
  baseSha: string;
  requestFile: string;
}

function seedTarget(home: string, task: string, files: TaskFiles, sandboxImage: string, id: string): Target {
  const work = join(home, "targets", task);
  const repoUrl = `${work}.git`;
  rmSync(work, { recursive: true, force: true });
  rmSync(repoUrl, { recursive: true, force: true });
  const trusted = { cwd: home, sshCommand: NO_SSH };
  git(trusted, ["clone", "--quiet", "--no-hardlinks", "--", join(files.logs, "image.git"), work]);
  const checkout = { ...trusted, cwd: work };
  git(checkout, ["checkout", "--quiet", "-B", "main"]);
  const { testCommand, testGlobs } = recipeFor(id);
  mkdirSync(join(work, ".factory"), { recursive: true });
  writeFileSync(join(work, CONFIG_PATH), stringify({ tracker_project: "HARD", test_command: testCommand, sandbox_image: sandboxImage, test_globs: testGlobs }));
  git(checkout, ["add", "--force", "--", CONFIG_PATH]);
  git(checkout, ["commit", "--quiet", "-m", "Add the factory config"]);
  git(trusted, ["clone", "--quiet", "--bare", "--no-hardlinks", "--", work, repoUrl]);
  // The run looks for a deploy key per repository; a local path never uses it.
  writeFileSync(join(home, "keys", task), "");
  const requestFile = join(home, "requests", `${task}.md`);
  writeFileSync(requestFile, requestText(readFileSync(join(files.dir, "instruction.md"), "utf8")));
  return { repoUrl, baseSha: headSha(checkout), requestFile };
}

// Only the pull request description: the rest of the instruction is about the benchmark's own container.
export function requestText(instruction: string): string {
  const description = DESCRIPTION.exec(instruction)?.[1]?.trim();
  if (!description) throw new Error("the task instruction has no pull request description");
  const lines = description.split("\n");
  const titleIndex = lines.findIndex((line) => line.replace(TITLE_LABEL, "").trim() !== "");
  const title = lines[titleIndex]!.replace(TITLE_LABEL, "").trim();
  return `# ${title}\n\n${lines.slice(titleIndex + 1).join("\n").trim()}\n`;
}

async function runAndGrade(env: FactoryEnv, home: string, job: { task: string; files: TaskFiles; target: Target }): Promise<HardResult> {
  const { task, files, target } = job;
  const isolated = { ...env, home, repos: [target.repoUrl], planUrl: undefined, planApiKey: undefined, planAgentApiKey: undefined };
  const startedAt = Date.now();
  const factoryCommit = headSha({ cwd: REPO_ROOT, sshCommand: NO_SSH });
  let run: RunResult;
  try {
    run = await executeRun({ repoUrl: target.repoUrl, requestArgument: target.requestFile, env: isolated });
  } catch (error) {
    return { task, status: "crashed", resolved: undefined, costUsd: undefined, minutes: minutesSince(startedAt), runId: undefined, message: String(error), factoryCommit };
  }
  const minutes = minutesSince(startedAt);
  const changed = run.status === "merged" ? { cwd: target.repoUrl, sshCommand: NO_SSH } : { cwd: join(home, "runs", run.runId, "worktree"), sshCommand: NO_SSH };
  const resolved = run.status === "parked" ? undefined : grade(files, patchOf(changed, target.baseSha), run.runId);
  return { task, status: run.status, resolved, costUsd: run.costUsd, minutes, runId: run.runId, message: run.message, factoryCommit };
}

// A run that gave up is graded too: a correct patch it refused to merge is a false alarm of its own gates.
function patchOf(repository: GitContext, baseSha: string): string {
  return git(repository, ["diff", "--binary", "--no-ext-diff", "--no-textconv", baseSha, "HEAD", "--", ".", ":(exclude).factory"]);
}

function minutesSince(startedAt: number): number {
  return Math.round((Date.now() - startedAt) / MS_PER_MINUTE);
}
