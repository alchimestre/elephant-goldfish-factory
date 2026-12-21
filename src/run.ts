import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { CONFIG_PATH, parseFactoryConfig, type FactoryConfig } from "./config.ts";
import type { Elephant, Harnesses, RunBase, RunContext, Spec } from "./context.ts";
import { FactoryDb, type StoredRun } from "./db.ts";
import { assertRepoListed, type FactoryEnv } from "./env.ts";
import { GiveUpError, PausedError, type Phase } from "./errors.ts";
import { adaptHarnesses, withPhaseHooks } from "./extensions/call.ts";
import { loadExtensions } from "./extensions/load.ts";
import { activateExtensions, EMPTY_EXTENSIONS, type ExtensionSet } from "./extensions/set.ts";
import { cloneReadOnly, deployKeySshCommand } from "./git.ts";
import { HermesHarness } from "./harness/hermes.ts";
import { PiHarness } from "./harness/pi.ts";
import { RUN_ID_SUFFIX_BYTES } from "./limits.ts";
import { runShutdownHooks, trackProcessGroups } from "./process.ts";
import { log } from "./log.ts";
import { finishElephant, memoryLocation, recordOperatorEdits } from "./memory.ts";
import { loadModels } from "./models.ts";
import { acceptanceIdsIn, type Task } from "./tasks.ts";
import { CONFINE_EXTENSION, EXTENSIONS_DIR, TARGET_EXTENSIONS_PATH } from "./paths.ts";
import { alignPhase } from "./phases/align.ts";
import { baselinePhase } from "./phases/baseline.ts";
import { evaluatePhase } from "./phases/evaluate.ts";
import { implementPhase } from "./phases/implement.ts";
import { mergePhase } from "./phases/merge.ts";
import { planPhase, readTaskList } from "./phases/plan.ts";
import { pauseRepository, readRepositoryConfig } from "./repository.ts";
import { loadRequest, type Request } from "./request.ts";
import { restoreWorktree, stopLeftovers, trackElephantTurns } from "./resume.ts";
import { isPending, isProcessAlive, RunState, stepToResume, type Step } from "./run-state.ts";
import { noReporter, openTrackerReporter, RunCanceledError, type AgentRunRef, type RunReporter } from "./tracker/reporter.ts";
import type { RunEnd } from "./tracker/run-end.ts";

const ISO_SECONDS_LENGTH = 15;

type ResumedFrom = "dead_process" | "pause";

export interface RunInput {
  repoUrl: string;
  requestArgument: string;
  env: FactoryEnv;
  agentRun?: AgentRunRef;
}

export interface RunResult {
  runId: string;
  status: "merged" | "gave_up" | "paused" | "canceled";
  mergedSha?: string;
  message?: string;
  costUsd: number;
}

export async function executeRun(input: RunInput): Promise<RunResult> {
  return driveRun(await createRun(input));
}

export async function resumeRun(env: FactoryEnv, runId: string): Promise<RunResult> {
  const { base, resumedFrom } = await reopenRun(env, runId);
  return driveRun(base, resumedFrom);
}

async function driveRun(base: RunBase, resumedFrom?: ResumedFrom): Promise<RunResult> {
  try {
    base.reporter.start();
    const mergedSha = await racePipeline(base, resumedFrom);
    base.db.updateRun(base.id, { status: "merged", mergedSha, endedAt: new Date().toISOString() });
    await base.reporter.finish({ kind: "merged", sha: mergedSha });
    return { runId: base.id, status: "merged", mergedSha, costUsd: base.db.runCostUsd(base.id) };
  } catch (error) {
    return await endUnmerged(base, error);
  } finally {
    trackProcessGroups(undefined);
    base.db.close();
  }
}

// After a cancel the abandoned pipeline may still reject; nothing awaits it any more.
function racePipeline(base: RunBase, resumedFrom?: ResumedFrom): Promise<string> {
  const pipeline = runPipeline(base, resumedFrom);
  pipeline.catch(() => {});
  return Promise.race([pipeline, base.reporter.canceled]);
}

async function endUnmerged(base: RunBase, error: unknown): Promise<RunResult> {
  const endedAt = new Date().toISOString();
  if (error instanceof RunCanceledError) {
    runShutdownHooks();
    base.db.updateRun(base.id, { status: "canceled", message: error.message, endedAt });
    await base.reporter.finish({ kind: "canceled" });
    return { runId: base.id, status: "canceled", message: error.message, costUsd: base.db.runCostUsd(base.id) };
  }
  if (error instanceof PausedError) return endPaused(base, error);
  if (!(error instanceof GiveUpError)) {
    base.db.updateRun(base.id, { status: "crashed", message: String(error), endedAt });
    await base.reporter.finish({ kind: "crashed", message: String(error) });
    throw error;
  }
  base.db.updateRun(base.id, { status: "gave_up", phase: error.phase, message: error.message, endedAt });
  await base.reporter.finish(giveUpEnd(error));
  return { runId: base.id, status: "gave_up", message: `${error.phase}: ${error.message}`, costUsd: base.db.runCostUsd(base.id) };
}

// The repository's pause is committed first: a failed commit leaves the run paused, and the daemon's next resume attempt re-detects the red main.
async function endPaused(base: RunBase, error: PausedError): Promise<RunResult> {
  try {
    pauseRepository(base.git.sshCommand, base.repoUrl);
  } catch (pauseError) {
    log(`could not commit paused: true to ${base.repoUrl}: ${(pauseError as Error).message}`);
  }
  base.db.updateRun(base.id, { status: "paused", phase: error.phase, message: error.message });
  await base.reporter.finish({ kind: "paused", message: error.message });
  return { runId: base.id, status: "paused", message: error.message, costUsd: base.db.runCostUsd(base.id) };
}

function giveUpEnd(error: GiveUpError): RunEnd {
  return { kind: "gave_up", phase: error.phase, message: error.message };
}

interface BaseParts {
  id: string;
  dir: string;
  repoUrl: string;
  request: Request;
  env: FactoryEnv;
  db: FactoryDb;
  state: RunState;
  sshCommand: string;
  agentRun: AgentRunRef | undefined;
}

async function createRun(input: RunInput): Promise<RunBase> {
  const request = await loadRequest(input.requestArgument, { url: input.env.planUrl, apiKey: input.env.planApiKey });
  const sshCommand = deployKeySshCommand(deployKeyPath(input.env.home, input.repoUrl));
  const id = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, ISO_SECONDS_LENGTH)}-${randomBytes(RUN_ID_SUFFIX_BYTES).toString("hex")}`;
  const dir = join(input.env.home, "runs", id);
  mkdirSync(dir, { recursive: true });
  const db = new FactoryDb(join(input.env.home, "factory.sqlite"));
  db.createRun({ id, repoUrl: input.repoUrl, requestKey: request.key, requestTitle: request.title });
  const state = new RunState(db, id);
  state.recordStart(input.requestArgument, input.agentRun);
  return assembleBase({ id, dir, repoUrl: input.repoUrl, request, env: input.env, db, state, sshCommand, agentRun: input.agentRun });
}

async function reopenRun(env: FactoryEnv, runId: string): Promise<{ base: RunBase; resumedFrom: ResumedFrom }> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    const stored = db.getRun(runId);
    if (!stored) throw new Error(`no run ${runId}`);
    assertRepoListed(stored.repoUrl, env.repos);
    const sshCommand = deployKeySshCommand(deployKeyPath(env.home, stored.repoUrl));
    const resumedFrom = resumedFromOf(stored, sshCommand);
    if (!db.takeOverRun(runId, stored.pid, process.pid)) throw new Error(`run ${runId} was taken over by another process`);
    const state = new RunState(db, runId);
    const request = await loadRequest(state.requestArgument(), { url: env.planUrl, apiKey: env.planApiKey });
    const base = await assembleBase({ id: runId, dir: join(env.home, "runs", runId), repoUrl: stored.repoUrl, request, env, db, state, sshCommand, agentRun: state.agentRun() });
    return { base, resumedFrom };
  } catch (error) {
    db.close();
    throw error;
  }
}

function resumedFromOf(stored: StoredRun, sshCommand: string): ResumedFrom {
  if (stored.status === "paused") {
    if (readRepositoryConfig(sshCommand, stored.repoUrl).paused) throw new Error(`${stored.repoUrl} is still paused; set paused: false in ${CONFIG_PATH} to resume run ${stored.id}`);
    return "pause";
  }
  if (stored.status !== "running") throw new Error(`run ${stored.id} is ${stored.status}; only a running or paused run is resumed`);
  if (isProcessAlive(stored.pid)) throw new Error(`run ${stored.id} is still running in process ${stored.pid}`);
  return "dead_process";
}

async function assembleBase(parts: BaseParts): Promise<RunBase> {
  const { id, dir, db, state, env } = parts;
  const reporter = await reporterFor(parts);
  db.onStep((step) => reporter.step(step));
  trackProcessGroups(state.groupTracker());
  log(`run ${id}: ${parts.request.key} ${parts.request.title}`);
  return {
    id,
    dir,
    worktree: join(dir, "worktree"),
    repoUrl: parts.repoUrl,
    request: parts.request,
    env,
    db,
    state,
    git: { cwd: dir, sshCommand: parts.sshCommand },
    models: loadModels(),
    harnesses: harnessesFor(env, dir),
    reporter,
  };
}

async function reporterFor(parts: BaseParts): Promise<RunReporter> {
  if (!parts.agentRun) return noReporter;
  const { id, request } = parts;
  const projectKey = request.key.slice(0, request.key.lastIndexOf("-"));
  return openTrackerReporter({ env: parts.env, agentRun: parts.agentRun, runId: id, runDir: parts.dir, branch: runBranch(id), projectKey, state: parts.state });
}

function runBranch(runId: string): string {
  return `factory/${runId}`;
}

export function deployKeyPath(home: string, repoUrl: string): string {
  const key = join(home, "keys", basename(repoUrl, ".git"));
  if (!existsSync(key)) throw new Error(`no deploy key at ${key}`);
  return key;
}

function harnessesFor(env: FactoryEnv, runDir: string, extensions: ExtensionSet = EMPTY_EXTENSIONS): Harnesses {
  const pi = new PiHarness({ agentDir: join(env.home, "pi-agent"), confineExtension: CONFINE_EXTENSION, tools: extensions.tools });
  return adaptHarnesses(extensions, {
    elephant: new HermesHarness({ runDir, pythonLibs: join(env.home, "pylibs") }),
    implementer: pi,
    planReviewer: pi,
    codeReviewer: pi,
  });
}

async function openWorktree(base: RunBase, from: Step): Promise<RunContext> {
  if (from === "baseline") {
    rmSync(base.worktree, { recursive: true, force: true });
    cloneReadOnly(base.git, base.repoUrl, base.worktree, runBranch(base.id));
  }
  const git = { ...base.git, cwd: base.worktree };
  const config = readConfig(base.worktree);
  const extensions = await loadExtensions({ factory: EXTENSIONS_DIR, target: join(base.worktree, TARGET_EXTENSIONS_PATH) });
  activateExtensions(extensions, join(base.dir, "roles"));
  log(`extensions: ${extensions.owners.join(", ") || "none"}`);
  return { ...base, git, config, harnesses: harnessesFor(base.env, base.dir, extensions) };
}

function readConfig(worktree: string): FactoryConfig {
  try {
    return parseFactoryConfig(readFileSync(join(worktree, CONFIG_PATH), "utf8"));
  } catch (error) {
    throw new GiveUpError("baseline", `the factory config check failed: ${(error as Error).message}`);
  }
}

// A canceled run's abandoned pipeline stops here, at its next phase.
export function enter(context: RunContext, phase: Phase): void {
  context.reporter.assertNotCanceled();
  log(`phase: ${phase}`);
  context.db.updateRun(context.id, { phase });
  context.reporter.phase(phase);
}

async function runPipeline(base: RunBase, resumedFrom?: ResumedFrom): Promise<string> {
  const from = resumedFrom ? stepToResume(base.state.completedStep()) : "baseline";
  if (resumedFrom) {
    log(`resuming from ${from}`);
    await stopLeftovers(base);
  }
  const context = await openWorktree(base, from);
  recordOperatorEdits(memoryLocation(context));
  await settleWorktree(context, from, resumedFrom);
  const elephant = startElephant(context, resumedFrom !== undefined);
  let outcome: string | undefined;
  try {
    const mergedSha = await designBuildMerge(context, elephant, from);
    outcome = "merged";
    return mergedSha;
  } catch (error) {
    if (error instanceof GiveUpError && !(error instanceof PausedError)) outcome = `gave up in ${error.phase}: ${error.message}`;
    throw error;
  } finally {
    await finishElephant(context, elephant, outcome);
  }
}

async function settleWorktree(context: RunContext, from: Step, resumedFrom?: ResumedFrom): Promise<void> {
  if (isPending(from, "baseline")) {
    enter(context, "baseline");
    await baselinePhase(context);
    context.state.completeStep("baseline");
    return;
  }
  if (resumedFrom === "pause") {
    enter(context, "baseline");
    await baselinePhase(context, true);
  }
  await restoreWorktree(context, from);
}

function startElephant(context: RunContext, resuming: boolean): Elephant {
  const sessionId = resuming ? context.db.elephantSessionId(context.id) : undefined;
  const resume = sessionId
    ? { sessionId, interrupted: context.state.elephantTurnOpen(), spent: context.db.elephantUsage(context.id) }
    : undefined;
  const session = context.harnesses.elephant.start({ worktree: context.worktree, pin: context.models.elephant, token: context.env.anthropicToken, resume });
  return trackElephantTurns(context, session);
}

async function designBuildMerge(context: RunContext, elephant: Elephant, from: Step): Promise<string> {
  const spec = isPending(from, "align") ? await alignStep(context, elephant) : specOfRun(context);
  const tasks = isPending(from, "plan") ? await planStep(context, elephant, spec) : readTaskList(context.dir);
  if (isPending(from, "implement")) await implementStep(context, elephant, spec, tasks);
  if (isPending(from, "evaluate")) await evaluateStep(context, spec, tasks);
  enter(context, "merge");
  return mergePhase(context, spec);
}

async function alignStep(context: RunContext, elephant: Elephant): Promise<Spec> {
  enter(context, "align");
  const spec = await withPhaseHooks(context, "align", () => alignPhase(context, elephant));
  context.reporter.spec(spec.path, readFileSync(join(context.worktree, spec.path), "utf8"));
  context.state.completeStep("align");
  return spec;
}

function specOfRun(context: RunContext): Spec {
  const path = context.db.getRun(context.id)?.specPath;
  if (!path) throw new Error(`run ${context.id} completed Align without a recorded spec`);
  return { path, acceptanceIds: acceptanceIdsIn(readFileSync(join(context.worktree, path), "utf8")) };
}

async function planStep(context: RunContext, elephant: Elephant, spec: Spec): Promise<Task[]> {
  enter(context, "plan");
  const tasks = await withPhaseHooks(context, "plan", () => planPhase(context, elephant, spec));
  context.state.completeStep("plan");
  return tasks;
}

async function implementStep(context: RunContext, elephant: Elephant, spec: Spec, tasks: Task[]): Promise<void> {
  enter(context, "implement");
  await withPhaseHooks(context, "implement", () => implementEveryTask(context, elephant, spec, tasks));
  context.state.completeStep("implement");
}

async function implementEveryTask(context: RunContext, elephant: Elephant, spec: Spec, tasks: Task[]): Promise<void> {
  for (let index = context.state.tasksDone(); index < tasks.length; index += 1) {
    context.reporter.task(index + 1, tasks.length);
    await implementPhase(context, elephant, spec, tasks[index]!, index);
    context.state.completeTask(index);
  }
}

async function evaluateStep(context: RunContext, spec: Spec, tasks: Task[]): Promise<void> {
  enter(context, "evaluate");
  const report = await withPhaseHooks(context, "evaluate", () => evaluatePhase(context, spec, tasks));
  if (!report.passed) throw new GiveUpError("evaluate", report.summary);
  context.state.completeStep("evaluate");
}
