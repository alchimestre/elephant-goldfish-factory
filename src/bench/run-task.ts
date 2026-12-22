import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { allowedChanges, changesOutsideTask, testsNotChanged } from "../changes.ts";
import { dockerBackend } from "../container.ts";
import { changedFilesSince, cloneLocal, git, resetTo, type GitContext } from "../git.ts";
import type { PiHarness } from "../harness/pi.ts";
import type { TurnResult } from "../harness/harness.ts";
import { CODE_REVIEWERS, IMPLEMENTER_MAX_TURNS, IMPLEMENTER_TIMEOUT_MS, REVIEWER_ATTEMPTS, REVIEWER_MAX_TURNS, REVIEWER_TIMEOUT_MS } from "../limits.ts";
import type { ModelPin } from "../models.ts";
import { parseVerdict, type CheckVerdict } from "../review.ts";
import { parseFindings, type ReviewFinding } from "../plan-review.ts";
import { loadRole, roleFilePath } from "../roles.ts";
import { acceptanceIdsIn } from "../tasks.ts";
import { bulletList, fillTemplate, JSON_INDENT } from "../text.ts";
import type { BenchConfiguration } from "./candidates.ts";
import type { Fixture } from "./fixture.ts";
import type { RunRecord } from "./records.ts";
import type { CostCap } from "./spend.ts";
import type { CodeReviewTask, ImplementerTask, PlanReviewTask } from "./task-set.ts";

export interface BenchEnv {
  token: string;
  fixture: Fixture;
  pi: PiHarness;
  workRoot: string;
}

export type BenchTask =
  | { kind: "implement"; task: ImplementerTask }
  | { kind: "plan-review"; task: PlanReviewTask }
  | { kind: "code-review"; task: CodeReviewTask };

type Outcome = Pick<RunRecord, "passed" | "defects" | "caught" | "raised">;

interface Workspace {
  git: GitContext;
  worktree: string;
  specPath: string;
}

interface SessionRequest {
  role: string;
  prompt: string;
  timeoutMs: number;
  maxTurns: number;
}

const CONTAINER_NAME_BYTES = 4;
const NO_SSH = "";

export async function runTask(bench: BenchEnv, configuration: BenchConfiguration, item: BenchTask, rep: number, cap: CostCap): Promise<RunRecord> {
  const dir = mkdtempSync(join(bench.workRoot, "run-"));
  try {
    const workspace = openWorkspace(bench, dir, item.task.id);
    const outcome = await outcomeOf(bench, configuration.candidate.pin, item, workspace, cap);
    return { config: configuration.key, task: item.task.id, kind: item.kind, rep, costUsd: cap.spentUsd, capped: cap.exceeded, maxTurns: cap.maxTurns, longestMs: cap.longestMs, ...outcome };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function outcomeOf(bench: BenchEnv, pin: ModelPin, item: BenchTask, workspace: Workspace, cap: CostCap): Promise<Outcome> {
  if (item.kind === "implement") return implement(bench, pin, item.task, workspace, cap);
  if (item.kind === "plan-review") return planReview(bench, pin, item.task, workspace, cap);
  return codeReview(bench, pin, item.task, workspace, cap);
}

function openWorkspace(bench: BenchEnv, dir: string, taskId: string): Workspace {
  const worktree = join(dir, "worktree");
  cloneLocal({ cwd: bench.fixture.dir, sshCommand: NO_SSH }, worktree);
  const specPath = posix.join(bench.fixture.config.spec_dir, `bench-${taskId}.md`);
  return { git: { cwd: worktree, sshCommand: NO_SSH }, worktree, specPath };
}

function writeFiles(worktree: string, files: readonly { path: string; content: string }[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(worktree, file.path)), { recursive: true });
    writeFileSync(join(worktree, file.path), file.content);
  }
}

function commitAll(workspace: Workspace, message: string): string {
  git(workspace.git, ["add", "-A"]);
  git(workspace.git, ["commit", "--quiet", "-m", message]);
  return git(workspace.git, ["rev-parse", "HEAD"]).trim();
}

async function runSession(bench: BenchEnv, pin: ModelPin, workspace: Workspace, request: SessionRequest, cap: CostCap): Promise<TurnResult> {
  const session = bench.pi.start({ worktree: workspace.worktree, pin, token: bench.token, roleFile: roleFilePath(request.role) });
  const onEvent = cap.watch(() => void session.kill());
  const turn = await session.send(request.prompt, { timeoutMs: request.timeoutMs, maxTurns: request.maxTurns, maxCostUsd: cap.remainingUsd, onEvent });
  await session.close();
  cap.noteSession(turn);
  return turn;
}

async function implement(bench: BenchEnv, pin: ModelPin, task: ImplementerTask, workspace: Workspace, cap: CostCap): Promise<Outcome> {
  const { config } = bench.fixture;
  writeFiles(workspace.worktree, [{ path: workspace.specPath, content: task.spec }]);
  const base = commitAll(workspace, "bench spec");
  const prompt = fillTemplate(loadRole("implementer-task"), {
    task_title: task.title,
    spec_path: workspace.specPath,
    task_files: bulletList(task.files),
    task_acceptance: task.acceptance.join(", "),
    task_tests: bulletList(task.tests),
    test_command: config.test_command,
    feedback: "",
  });
  const turn = await runSession(bench, pin, workspace, { role: "implementer", prompt, timeoutMs: IMPLEMENTER_TIMEOUT_MS, maxTurns: IMPLEMENTER_MAX_TURNS }, cap);
  if (turn.status !== "ok") return { passed: false };
  const changed = changedFilesSince(workspace.git, base);
  const outside = changesOutsideTask(changed, allowedChanges(task, config));
  if (outside.length > 0 || testsNotChanged(task, changed).length > 0) return { passed: false };
  writeFiles(workspace.worktree, task.hidden_tests);
  const name = `egf-bench-${randomBytes(CONTAINER_NAME_BYTES).toString("hex")}`;
  const output = await dockerBackend.test({ image: config.sandbox_image, worktree: workspace.worktree, name, command: config.test_command });
  return { passed: output.ok };
}

async function planReview(bench: BenchEnv, pin: ModelPin, task: PlanReviewTask, workspace: Workspace, cap: CostCap): Promise<Outcome> {
  writeFiles(workspace.worktree, [{ path: workspace.specPath, content: task.spec }]);
  const prompt = fillTemplate(loadRole("plan-reviewer-task"), {
    spec_path: workspace.specPath,
    acceptance_ids: [...acceptanceIdsIn(task.spec)].join(", "),
    task_list: JSON.stringify({ tasks: task.task_list }, null, JSON_INDENT),
  });
  const request = { role: "plan-reviewer", prompt, timeoutMs: REVIEWER_TIMEOUT_MS, maxTurns: REVIEWER_MAX_TURNS };
  const findings = await firstUsable(cap, async (): Promise<ReviewFinding[] | undefined> => {
    const turn = await runSession(bench, pin, workspace, request, cap);
    return turn.status === "ok" ? tryParse(() => parseFindings(turn.summary, task.task_list.length)) : undefined;
  });
  const reported = findings ?? [];
  const caught = task.seeded_defects.filter((defect) => reported.some((finding) => finding.task === defect.task));
  return { defects: task.seeded_defects.length, caught: caught.length, raised: reported.length > 0 };
}

async function codeReview(bench: BenchEnv, pin: ModelPin, task: CodeReviewTask, workspace: Workspace, cap: CostCap): Promise<Outcome> {
  writeFiles(workspace.worktree, [{ path: workspace.specPath, content: task.spec }]);
  const base = commitAll(workspace, "bench spec");
  writeFiles(workspace.worktree, task.files);
  const head = commitAll(workspace, "bench change");
  const prompt = fillTemplate(loadRole("code-reviewer-task"), {
    spec_path: workspace.specPath,
    acceptance_ids: task.acceptance.join(", "),
    base,
    changed_files: bulletList(task.files.map((file) => file.path)),
    diff: git(workspace.git, ["diff", "--no-ext-diff", base, head]),
  });
  const request = { role: "code-reviewer", prompt, timeoutMs: REVIEWER_TIMEOUT_MS, maxTurns: REVIEWER_MAX_TURNS };
  const verdicts: (CheckVerdict[] | undefined)[] = [];
  for (let reviewer = 1; reviewer <= CODE_REVIEWERS && !cap.exceeded; reviewer += 1) {
    verdicts.push(await firstUsable(cap, () => codeVerdict(bench, pin, workspace, { request, ids: task.acceptance, head }, cap)));
  }
  const unmet = verdicts.flatMap((checks) => checks ?? []).filter((check) => !check.met).map((check) => check.id);
  const caught = task.seeded_defects.filter((defect) => unmet.includes(defect.check));
  const incomplete = verdicts.length < CODE_REVIEWERS || verdicts.includes(undefined);
  return { defects: task.seeded_defects.length, caught: caught.length, raised: unmet.length > 0 || incomplete };
}

// The sandbox blocks pushes, not commits, so a reviewer's commit is undone by returning to the head.
async function codeVerdict(bench: BenchEnv, pin: ModelPin, workspace: Workspace, review: { request: SessionRequest; ids: string[]; head: string }, cap: CostCap): Promise<CheckVerdict[] | undefined> {
  const turn = await runSession(bench, pin, workspace, review.request, cap);
  resetTo(workspace.git, review.head, false);
  return turn.status === "ok" ? tryParse(() => parseVerdict(turn.summary, review.ids, workspace.worktree)) : undefined;
}

async function firstUsable<T>(cap: CostCap, attempt: () => Promise<T | undefined>): Promise<T | undefined> {
  for (let attempts = 1; attempts <= REVIEWER_ATTEMPTS && !cap.exceeded; attempts += 1) {
    const result = await attempt();
    if (result !== undefined) return result;
  }
  return undefined;
}

function tryParse<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch {
    return undefined;
  }
}
