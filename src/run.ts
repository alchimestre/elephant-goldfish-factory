import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { assertWithinBudget, assertWithinDeadline, spendLimitUsd } from "./budget.ts";
import { RunClock } from "./clock.ts";
import { CONFIG_PATH, parseFactoryConfig, type FactoryConfig } from "./config.ts";
import type { Elephant, Harnesses, RunBase, RunContext, Spec } from "./context.ts";
import { FactoryDb, type StoredRun } from "./db.ts";
import { assertRepoListed, type FactoryEnv } from "./env.ts";
import { GiveUpError, ParkedError, type ParkReason, type Phase } from "./errors.ts";
import { adaptHarnesses, withPhaseHooks } from "./extensions/call.ts";
import { loadExtensions } from "./extensions/load.ts";
import { activateExtensions, EMPTY_EXTENSIONS, type ExtensionSet } from "./extensions/set.ts";
import { cloneReadOnly, deployKeySshCommand, headSha, headTree, type GitContext } from "./git.ts";
import { exportPinnedFactoryFiles } from "./pinned.ts";
import { HermesHarness } from "./harness/hermes.ts";
import { PiHarness } from "./harness/pi.ts";
import { RUN_ID_SUFFIX_BYTES } from "./limits.ts";
import { runShutdownHooks, trackProcessGroups } from "./process.ts";
import { log } from "./log.ts";
import { finishElephant, memoryLocation, recordOperatorEdits } from "./memory.ts";
import { meterHarnesses } from "./meter.ts";
import { loadModels } from "./models.ts";
import { acceptanceIdsIn } from "./tasks.ts";
import { RUN_IN_CONTAINER } from "./harness/pi/tool-names.ts";
import { CONFINE_EXTENSION, CONTAINER_TOOL_EXTENSION, EXTENSIONS_DIR, PINNED_DIR, TARGET_EXTENSIONS_PATH } from "./paths.ts";
import { alignPhase } from "./phases/align.ts";
import { baselinePhase } from "./phases/baseline.ts";
import { evaluatePhase, type EvaluateRerun } from "./phases/evaluate.ts";
import { assertDiffWithinCap, implementPhase, type Rerouted } from "./phases/implement.ts";
import { abandonRedo, mergePhase } from "./phases/merge.ts";
import { planPhase, readTaskList } from "./phases/plan.ts";
import { pauseRepository, readRepositoryConfig } from "./repository.ts";
import { loadRequest, type Request } from "./request.ts";
import { applyReroute, clearRouteNote, routeBlockedEvaluate } from "./reroute.ts";
import { restoreWorktree, stopLeftovers, trackElephantTurns } from "./resume.ts";
import { isPending, PARK_REASON_KEY, PARKED_UNTIL_KEY, parkReasonOf, RunState, runProcessAlive, stepToResume, type Step } from "./run-state.ts";
import { acceptRequesterEdits, applyVerdict, assertRevisionRoundsLeft, awaitSpecApproval, recordSpecReviewMarker, resumeKindOf, reviewVerdict, type ResumeKind } from "./spec-review.ts";
import { noReporter, prepareTrackerReporter, RunCanceledError, type AgentRunRef, type RunReporter } from "./tracker/reporter.ts";
import type { RunEnd } from "./tracker/run-end.ts";
import { logExhaustedWindows, readHermesUsage, usageResetAt } from "./usage-windows.ts";

const ISO_SECONDS_LENGTH = 15;

type ResumedFrom = "dead_process" | "repository_paused" | "usage_window" | ResumeKind;
type Stage = Exclude<Step, "baseline">;

class RoutedBackError extends Error {
  stage: Exclude<Stage, "merge">;

  constructor(stage: Exclude<Stage, "merge">) {
    super(`Evaluate after a merge redo sent the run back to ${stage}`);
    this.name = "RoutedBackError";
    this.stage = stage;
  }
}

export interface RunInput {
  repoUrl: string;
  requestArgument: string;
  env: FactoryEnv;
  agentRun?: AgentRunRef;
}

export interface RunResult {
  runId: string;
  status: "merged" | "gave_up" | "parked" | "canceled";
  mergedSha?: string;
  message?: string;
  costUsd: number;
}

export async function executeRun(input: RunInput): Promise<RunResult> {
  return driveRun(await createRun(input));
}

export async function resumeRun(env: FactoryEnv, runId: string, agentRun?: AgentRunRef): Promise<RunResult> {
  const { base, resumedFrom } = await reopenRun(env, runId, agentRun);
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
  if (error instanceof ParkedError) return endParked(base, error);
  if (!(error instanceof GiveUpError)) {
    base.db.updateRun(base.id, { status: "crashed", message: String(error), endedAt });
    await base.reporter.finish({ kind: "crashed", message: String(error) });
    throw error;
  }
  base.db.updateRun(base.id, { status: "gave_up", phase: error.phase, message: error.message, endedAt });
  await base.reporter.finish(giveUpEnd(error));
  return { runId: base.id, status: "gave_up", message: `${error.phase}: ${error.message}`, costUsd: base.db.runCostUsd(base.id) };
}

// The run keeps its state and frees the run slot. Its clock stops here and restarts at the resume; the status flips last, so a crash before it re-parks the run.
async function endParked(base: RunBase, error: ParkedError): Promise<RunResult> {
  if (error.reason === "repository_paused") commitRepositoryPause(base);
  const until = error.reason === "usage_window" ? (error.until ?? (await usageResetAt(readHermesUsage))) : undefined;
  const message = until ? `${error.message}; the run resumes after ${until.toISOString()}` : error.message;
  new RunClock(base.state).elapsedMs();
  const ordinal = base.state.parkCount() + 1;
  await base.reporter.finish({ kind: "parked", reason: error.reason, message, ordinal, round: base.state.specRounds() });
  if (error.reason === "spec_review") await recordSpecReviewMarker(base);
  base.db.transaction(() => {
    base.state.set(PARK_REASON_KEY, error.reason);
    base.state.recordPark(ordinal);
    if (until) base.state.set(PARKED_UNTIL_KEY, until.toISOString());
    base.db.updateRun(base.id, { status: "parked", phase: error.phase, message });
  });
  return { runId: base.id, status: "parked", message, costUsd: base.db.runCostUsd(base.id) };
}

// The pause is committed before the run parks: a failed commit leaves the run parked, and the daemon's next resume attempt re-detects the red main.
function commitRepositoryPause(base: RunBase): void {
  try {
    pauseRepository(base.git.sshCommand, base.repoUrl);
  } catch (pauseError) {
    log(`could not commit paused: true to ${base.repoUrl}: ${(pauseError as Error).message}`);
  }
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
  models: RunBase["models"];
  openReporter: (state: RunState) => RunReporter;
}

async function createRun(input: RunInput): Promise<RunBase> {
  const request = await loadRequest(input.requestArgument, { url: input.env.planUrl, apiKey: input.env.planApiKey });
  const sshCommand = deployKeySshCommand(deployKeyPath(input.env.home, input.repoUrl));
  const id = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, ISO_SECONDS_LENGTH)}-${randomBytes(RUN_ID_SUFFIX_BYTES).toString("hex")}`;
  const dir = join(input.env.home, "runs", id);
  const models = loadModels();
  const openReporter = await prepareReporter(input.env, input.agentRun, { id, dir, request });
  mkdirSync(dir, { recursive: true });
  const db = new FactoryDb(join(input.env.home, "factory.sqlite"));
  db.createRun({ id, repoUrl: input.repoUrl, requestKey: request.key, requestTitle: request.title });
  const state = new RunState(db, id);
  state.recordStart(input.requestArgument, input.agentRun);
  state.recordProcessStart();
  return assembleBase({ id, dir, repoUrl: input.repoUrl, request, env: input.env, db, state, sshCommand, models, openReporter });
}

async function reopenRun(env: FactoryEnv, runId: string, agentRun?: AgentRunRef): Promise<{ base: RunBase; resumedFrom: ResumedFrom }> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    const stored = db.getRun(runId);
    if (!stored) throw new Error(`no run ${runId}`);
    assertRepoListed(stored.repoUrl, env.repos);
    const sshCommand = deployKeySshCommand(deployKeyPath(env.home, stored.repoUrl));
    const state = new RunState(db, runId);
    const dir = join(env.home, "runs", runId);
    const parkReason = stored.status === "parked" ? parkReasonOf(db, runId) : undefined;
    const verdict = parkReason === "spec_review" ? await reviewVerdict({ env, state, repoUrl: stored.repoUrl, git: { cwd: dir, sshCommand }, branch: runBranch(runId) }) : undefined;
    const resumedFrom = verdict ? resumeKindOf(verdict) : resumedFromOf(stored, parkReason, sshCommand, runProcessAlive(db, stored));
    const request = await loadRequest(state.requestArgument(), { url: env.planUrl, apiKey: env.planApiKey });
    const models = loadModels();
    const openReporter = await prepareReporter(env, agentRun ?? state.agentRun(), { id: runId, dir, request });
    if (!db.takeOverRun(runId, stored.pid, process.pid)) throw new Error(`run ${runId} was taken over by another process`);
    state.recordProcessStart();
    if (verdict) applyVerdict(state, verdict);
    if (agentRun) state.recordAgentRun(agentRun);
    const base = await assembleBase({ id: runId, dir, repoUrl: stored.repoUrl, request, env, db, state, sshCommand, models, openReporter });
    return { base, resumedFrom };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function resumedFromOf(stored: StoredRun, parkReason: ParkReason | undefined, sshCommand: string, processAlive: boolean): ResumedFrom {
  if (stored.status === "parked") return resumedFromPark(stored, parkReason, sshCommand);
  if (stored.status !== "running") throw new Error(`run ${stored.id} is ${stored.status}; only a running or parked run is resumed`);
  if (processAlive) throw new Error(`run ${stored.id} is still running in process ${stored.pid}`);
  return "dead_process";
}

function resumedFromPark(stored: StoredRun, parkReason: ParkReason | undefined, sshCommand: string): ResumedFrom {
  if (parkReason === "usage_window") return "usage_window";
  if (parkReason !== "repository_paused") throw new Error(`run ${stored.id} is parked for ${parkReason ?? "an unrecorded reason"}; only a usage window or a repository pause resumes here`);
  if (readRepositoryConfig(sshCommand, stored.repoUrl).paused) throw new Error(`${stored.repoUrl} is still paused; set paused: false in ${CONFIG_PATH} to resume run ${stored.id}`);
  return "repository_paused";
}

function assembleBase(parts: BaseParts): RunBase {
  const { id, dir, db, state, env } = parts;
  const reporter = parts.openReporter(state);
  db.onStep((step) => reporter.step(step));
  trackProcessGroups(state.groupTracker());
  new RunClock(state).restart();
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
    models: parts.models,
    harnesses: harnessesFor(env, dir),
    reporter,
  };
}

async function prepareReporter(env: FactoryEnv, agentRun: AgentRunRef | undefined, run: { id: string; dir: string; request: Request }): Promise<(state: RunState) => RunReporter> {
  if (!agentRun) return () => noReporter;
  const { id, dir, request } = run;
  const projectKey = request.key.slice(0, request.key.lastIndexOf("-"));
  return prepareTrackerReporter({ env, agentRun, runId: id, runDir: dir, branch: runBranch(id), projectKey });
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
  const layout = { agentDir: join(env.home, "pi-agent"), confineExtension: CONFINE_EXTENSION };
  const pi = new PiHarness({ ...layout, tools: extensions.tools });
  const containerTool = { name: RUN_IN_CONTAINER, piExtension: CONTAINER_TOOL_EXTENSION };
  return adaptHarnesses(extensions, {
    elephant: new HermesHarness({ runDir, pythonLibs: join(env.home, "pylibs") }),
    implementer: new PiHarness({ ...layout, tools: [...extensions.tools, containerTool] }),
    planReviewer: pi,
    codeReviewer: pi,
  });
}

async function openWorktree(base: RunBase, from: Step): Promise<RunContext> {
  const git = { ...base.git, cwd: base.worktree };
  if (from === "baseline") {
    rmSync(base.worktree, { recursive: true, force: true });
    cloneReadOnly(base.git, base.repoUrl, base.worktree, runBranch(base.id));
    base.state.recordMainSha(headSha(git));
  }
  const pinned = pinFactoryFiles(base, git, from);
  const config = readConfig(pinned);
  const extensions = await loadExtensions({ factory: EXTENSIONS_DIR, target: join(pinned, TARGET_EXTENSIONS_PATH) });
  activateExtensions(extensions, join(base.dir, "roles"));
  log(`extensions: ${extensions.owners.join(", ") || "none"}`);
  const remainingUsd = () => spendLimitUsd(config.run_budget_usd, base.state.reserveReleased()) - base.db.runCostUsd(base.id);
  return { ...base, git, config, harnesses: meterHarnesses(harnessesFor(base.env, base.dir, extensions), remainingUsd) };
}

// Config and extensions come from the main commit the run cloned, never from the worktree a session can write.
// They are exported once, at baseline: after sessions ran, the worktree's .git is not trusted to hold the commit's objects.
export function pinFactoryFiles(base: Pick<RunBase, "state" | "dir">, git: GitContext, from: Step): string {
  const pinned = join(base.dir, PINNED_DIR);
  if (from !== "baseline") {
    if (!existsSync(pinned)) throw new GiveUpError("baseline", "the factory files pinned at baseline are missing");
    return pinned;
  }
  const sha = base.state.mainSha();
  if (!sha) throw new GiveUpError("baseline", "the run recorded no main commit to read the factory config from");
  exportPinnedFactoryFiles(git, sha, pinned);
  return pinned;
}

export function readConfig(factoryRoot: string): FactoryConfig {
  try {
    return parseFactoryConfig(readFileSync(join(factoryRoot, CONFIG_PATH), "utf8"));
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
  context.state.setReserveReleased(false);
  try {
    const mergedSha = await designBuildMerge(context, elephant, from);
    outcome = "merged";
    return mergedSha;
  } catch (error) {
    if (error instanceof GiveUpError) outcome = `gave up in ${error.phase}: ${error.message}`;
    throw error;
  } finally {
    context.state.setReserveReleased(true);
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
  if (resumedFrom === "revision") acceptRequesterEdits(context, runBranch(context.id));
  if (resumedFrom === "repository_paused" || resumedFrom === "approval") {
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

const STAGES: Record<Exclude<Stage, "merge">, (context: RunContext, elephant: Elephant) => Promise<Stage>> = {
  align: alignStep,
  plan: planStep,
  implement: implementStep,
  evaluate: evaluateStep,
};

// Each stage returns the next one: Implement and Evaluate may send the run back to Plan or Align, or Evaluate back to Implement.
async function designBuildMerge(context: RunContext, elephant: Elephant, from: Step): Promise<string> {
  let stage: Stage = from === "baseline" ? "align" : from;
  for (;;) {
    while (stage !== "merge") {
      await checkpoint(context, stage);
      stage = await STAGES[stage](context, elephant);
    }
    await checkpoint(context, stage);
    enter(context, "merge");
    try {
      return await mergePhase(context, specOfRun(context), (rerun) => reevaluateAtMerge(context, elephant, rerun));
    } catch (error) {
      if (!(error instanceof RoutedBackError)) throw error;
      abandonRedo(context);
      stage = error.stage;
    }
  }
}

// Before each phase step: the run is not canceled and is within budget and deadline.
async function checkpoint(context: RunContext, phase: Phase): Promise<void> {
  context.reporter.assertNotCanceled();
  assertWithinBudget(context.db, context.id, context.config.run_budget_usd, phase);
  assertWithinDeadline(context.db, context.id, phase);
  await logExhaustedWindows(readHermesUsage);
}

// The route note is read by the step that follows a re-plan or re-align and is dropped with that step's completion.
function completeStepAndNote(context: RunContext, step: Step): void {
  context.db.transaction(() => {
    clearRouteNote(context);
    context.state.completeStep(step);
  });
}

async function alignStep(context: RunContext, elephant: Elephant): Promise<Stage> {
  enter(context, "align");
  assertRevisionRoundsLeft(context.state);
  const spec = await withPhaseHooks(context, "align", () => alignPhase(context, elephant));
  context.reporter.spec(spec.path, readFileSync(join(context.worktree, spec.path), "utf8"), context.state.specRounds());
  completeStepAndNote(context, "align");
  return "plan";
}

function specOfRun(context: RunContext): Spec {
  const path = context.db.getRun(context.id)?.specPath;
  if (!path) throw new Error(`run ${context.id} completed Align without a recorded spec`);
  return { path, acceptanceIds: acceptanceIdsIn(readFileSync(join(context.worktree, path), "utf8")) };
}

async function planStep(context: RunContext, elephant: Elephant): Promise<Stage> {
  const backToAlign = await awaitSpecApproval(context, runBranch(context.id));
  if (backToAlign) return backToAlign;
  enter(context, "plan");
  await withPhaseHooks(context, "plan", () => planPhase(context, elephant, specOfRun(context)));
  completeStepAndNote(context, "plan");
  return "implement";
}

async function implementStep(context: RunContext, elephant: Elephant): Promise<Stage> {
  enter(context, "implement");
  const spec = specOfRun(context);
  const rerouted = await withPhaseHooks(context, "implement", () => implementEveryTask(context, elephant, spec));
  if (rerouted) return applyReroute(context, rerouted.route, rerouted.reason);
  context.state.completeStep("implement");
  return "evaluate";
}

async function implementEveryTask(context: RunContext, elephant: Elephant, spec: Spec): Promise<Rerouted | undefined> {
  const tasks = readTaskList(context.dir);
  for (let index = context.state.tasksDone(); index < tasks.length; index += 1) {
    context.reporter.task(index + 1, tasks.length);
    const rerouted = await implementPhase(context, elephant, spec, tasks[index]!, index);
    if (rerouted) return rerouted;
    assertDiffWithinCap(context, spec);
    context.state.completeTask(index);
  }
  return undefined;
}

export async function evaluateStep(context: RunContext, elephant: Elephant, rerun?: EvaluateRerun): Promise<Stage> {
  enter(context, "evaluate");
  const spec = specOfRun(context);
  const { report, head, tree } = await withPhaseHooks(context, "evaluate", async () => {
    const evaluated = await evaluatePhase(context, spec, readTaskList(context.dir), rerun);
    return { report: evaluated, head: headSha(context.git), tree: headTree(context.git) };
  });
  if (report.passed) {
    context.db.transaction(() => {
      context.state.recordEvaluated(head, tree);
      context.state.completeStep("evaluate");
    });
    return "merge";
  }
  return routeBlockedEvaluate(context, elephant, spec, report);
}

// A redo's Evaluate that fails takes the same non-merge route as any blocked Evaluate; the merge is abandoned and the run goes back to that stage.
async function reevaluateAtMerge(context: RunContext, elephant: Elephant, rerun: EvaluateRerun): Promise<void> {
  const next = await evaluateStep(context, elephant, rerun);
  if (next !== "merge") throw new RoutedBackError(next);
  enter(context, "merge");
}
