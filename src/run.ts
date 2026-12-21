import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CONFIG_PATH, parseFactoryConfig } from "./config.ts";
import type { Elephant, Harnesses, RunBase, RunContext } from "./context.ts";
import { FactoryDb } from "./db.ts";
import type { FactoryEnv } from "./env.ts";
import { GiveUpError, PausedError, type Phase } from "./errors.ts";
import { cloneReadOnly, deployKeySshCommand } from "./git.ts";
import { HermesHarness } from "./harness/hermes.ts";
import { PiHarness } from "./harness/pi.ts";
import { RUN_ID_SUFFIX_BYTES } from "./limits.ts";
import { runShutdownHooks } from "./process.ts";
import { log } from "./log.ts";
import { memoryLocation, recordOperatorEdits, updateMemory } from "./memory.ts";
import { loadModels } from "./models.ts";
import { CONFINE_EXTENSION } from "./paths.ts";
import { alignPhase } from "./phases/align.ts";
import { baselinePhase } from "./phases/baseline.ts";
import { evaluatePhase } from "./phases/evaluate.ts";
import { implementPhase } from "./phases/implement.ts";
import { mergePhase } from "./phases/merge.ts";
import { planPhase } from "./phases/plan.ts";
import { loadRequest } from "./request.ts";
import { noReporter, openTrackerReporter, RunCanceledError, type AgentRunRef, type RunReporter } from "./tracker/reporter.ts";
import type { RunEnd } from "./tracker/run-end.ts";

const ISO_SECONDS_LENGTH = 15;

export interface RunInput {
  repoUrl: string;
  requestArgument: string;
  env: FactoryEnv;
  agentRun?: AgentRunRef;
}

export interface RunResult {
  runId: string;
  status: "merged" | "gave_up" | "canceled";
  mergedSha?: string;
  message?: string;
  costUsd: number;
}

export async function executeRun(input: RunInput): Promise<RunResult> {
  const base = await createRun(input);
  try {
    base.reporter.start();
    const mergedSha = await racePipeline(base);
    base.db.updateRun(base.id, { status: "merged", mergedSha, endedAt: new Date().toISOString() });
    await base.reporter.finish({ kind: "merged", sha: mergedSha });
    return { runId: base.id, status: "merged", mergedSha, costUsd: base.db.runCostUsd(base.id) };
  } catch (error) {
    return await endUnmerged(base, error);
  } finally {
    base.db.close();
  }
}

// After a cancel the abandoned pipeline may still reject; nothing awaits it any more.
function racePipeline(base: RunBase): Promise<string> {
  const pipeline = runPipeline(base);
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
  if (!(error instanceof GiveUpError)) {
    base.db.updateRun(base.id, { status: "crashed", message: String(error), endedAt });
    await base.reporter.finish({ kind: "crashed", message: String(error) });
    throw error;
  }
  base.db.updateRun(base.id, { status: "gave_up", phase: error.phase, message: error.message, endedAt });
  await base.reporter.finish(giveUpEnd(error));
  return { runId: base.id, status: "gave_up", message: `${error.phase}: ${error.message}`, costUsd: base.db.runCostUsd(base.id) };
}

function giveUpEnd(error: GiveUpError): RunEnd {
  if (error instanceof PausedError) return { kind: "paused", message: error.message };
  return { kind: "gave_up", phase: error.phase, message: error.message };
}

async function createRun(input: RunInput): Promise<RunBase> {
  const request = await loadRequest(input.requestArgument, { url: input.env.planUrl, apiKey: input.env.planApiKey });
  const models = loadModels();
  const sshCommand = deployKeySshCommand(deployKeyPath(input.env.home, input.repoUrl));
  const id = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, ISO_SECONDS_LENGTH)}-${randomBytes(RUN_ID_SUFFIX_BYTES).toString("hex")}`;
  const dir = join(input.env.home, "runs", id);
  mkdirSync(dir, { recursive: true });
  const db = new FactoryDb(join(input.env.home, "factory.sqlite"));
  db.createRun({ id, repoUrl: input.repoUrl, requestKey: request.key, requestTitle: request.title });
  const worktree = join(dir, "worktree");
  const git = { cwd: dir, sshCommand };
  const reporter = await reporterFor(input, id, dir, request.key);
  db.onStep((step) => reporter.step(step));
  log(`run ${id}: ${request.key} ${request.title}`);
  return { id, dir, worktree, repoUrl: input.repoUrl, request, env: input.env, db, git, models, harnesses: harnessesFor(input.env, dir), reporter };
}

async function reporterFor(input: RunInput, runId: string, runDir: string, requestKey: string): Promise<RunReporter> {
  if (!input.agentRun) return noReporter;
  const projectKey = requestKey.slice(0, requestKey.lastIndexOf("-"));
  return openTrackerReporter({ env: input.env, agentRun: input.agentRun, runId, runDir, branch: runBranch(runId), projectKey });
}

function runBranch(runId: string): string {
  return `factory/${runId}`;
}

export function deployKeyPath(home: string, repoUrl: string): string {
  const key = join(home, "keys", basename(repoUrl, ".git"));
  if (!existsSync(key)) throw new Error(`no deploy key at ${key}`);
  return key;
}

function harnessesFor(env: FactoryEnv, runDir: string): Harnesses {
  const pi = new PiHarness({ agentDir: join(env.home, "pi-agent"), confineExtension: CONFINE_EXTENSION });
  return {
    elephant: new HermesHarness({ runDir, pythonLibs: join(env.home, "pylibs") }),
    implementer: pi,
    planReviewer: pi,
    codeReviewer: pi,
  };
}

async function openWorktree(base: RunBase): Promise<RunContext> {
  cloneReadOnly(base.git, base.repoUrl, base.worktree, runBranch(base.id));
  const git = { ...base.git, cwd: base.worktree };
  try {
    const config = parseFactoryConfig(readFileSync(join(base.worktree, CONFIG_PATH), "utf8"));
    return { ...base, git, config };
  } catch (error) {
    throw new GiveUpError("baseline", `the factory config check failed: ${(error as Error).message}`);
  }
}

function enter(context: RunContext, phase: Phase): void {
  log(`phase: ${phase}`);
  context.db.updateRun(context.id, { phase });
  context.reporter.phase(phase);
}

async function runPipeline(base: RunBase): Promise<string> {
  const context = await openWorktree(base);
  recordOperatorEdits(memoryLocation(context));
  enter(context, "baseline");
  await baselinePhase(context);
  const elephant = context.harnesses.elephant.start({ worktree: context.worktree, pin: context.models.elephant, token: context.env.anthropicToken });
  let outcome: string | undefined;
  try {
    const mergedSha = await designBuildMerge(context, elephant);
    outcome = "merged";
    return mergedSha;
  } catch (error) {
    if (error instanceof GiveUpError) outcome = `gave up in ${error.phase}: ${error.message}`;
    throw error;
  } finally {
    if (outcome) await updateMemory(context, elephant, outcome);
    await elephant.close();
  }
}

async function designBuildMerge(context: RunContext, elephant: Elephant): Promise<string> {
  enter(context, "align");
  const spec = await alignPhase(context, elephant);
  context.reporter.spec(spec.path, readFileSync(join(context.worktree, spec.path), "utf8"));
  enter(context, "plan");
  const tasks = await planPhase(context, elephant, spec);
  const [first] = tasks;
  if (tasks.length > 1) log(`the walking skeleton runs only the first of ${tasks.length} tasks`);
  enter(context, "implement");
  context.reporter.task(1, tasks.length);
  await implementPhase(context, elephant, spec, first!);
  enter(context, "evaluate");
  const report = await evaluatePhase(context, spec, [first!]);
  if (!report.passed) throw new GiveUpError("evaluate", report.summary);
  enter(context, "merge");
  return mergePhase(context, spec);
}
