import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FactoryConfig } from "./config.ts";
import { FactoryDb } from "./db.ts";
import { stringEnv, type FactoryEnv } from "./env.ts";
import { deployKeySshCommand } from "./git.ts";
import { FAILURE_TAIL_CHARS, GC_INTERVAL_MS } from "./limits.ts";
import { log, tail } from "./log.ts";
import { watchExtensions } from "./extensions/watch.ts";
import { EXTENSIONS_DIR, REPO_ROOT } from "./paths.ts";
import { startProcess } from "./process.ts";
import { readRepositoryConfig } from "./repository.ts";
import { resumeDeadRuns, resumeInProcess, resumeParkedRuns } from "./resume.ts";
import { parkedRunsFor } from "./run-state.ts";
import { collectGarbage } from "./retention.ts";
import { deployKeyPath } from "./run.ts";
import { parkedIssueIds, parkedRuns, rejectCanceledSpecReviews, type ParkedRun } from "./spec-review.ts";
import { TrackerApi, type ClaimedRun } from "./tracker/api.ts";
import { CLAIM_BACKLOG_LIMIT, CLAIM_POLL_INTERVAL_MS, PARKED_POLL_INTERVAL_MS, PAUSE_POLL_INTERVAL_MS, RUN_PROCESS_TIMEOUT_MS } from "./tracker/constants.ts";
import { ClaimBacklog } from "./tracker/queue.ts";
import { projectKeyOf } from "./tracker/review.ts";

const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const NO_USAGE = { inputTokens: 0, outputTokens: 0 };
const PARKING_CLAIM_OUTPUT = "The run is parked for spec review; delegate the issue back to answer.";

type PauseState = "clear" | "waiting" | "resumed";

// Reading every repository's config clones it, which can outlast the claim's lease, so a claim looks its repository up here and the map is rebuilt only on a miss.
const repositoryByProject = new Map<string, string>();

export async function runDaemon(env: FactoryEnv): Promise<never> {
  if (!env.planUrl || !env.planAgentApiKey) throw new Error("PLAN_URL and PLAN_AGENT_API_KEY are needed to run the daemon (see .env.example)");
  const api = new TrackerApi(env.planUrl, env.planAgentApiKey);
  refreshRepositoryMap(env);
  watchExtensions(EXTENSIONS_DIR);
  const backlog = new ClaimBacklog(api);
  backlog.start();
  let lastGcAt = 0;
  let lastParkedCheckAt = 0;
  let checkPauses = true;
  log("daemon: waiting for requests delegated to the factory user");
  for (;;) {
    if (Date.now() - lastGcAt >= GC_INTERVAL_MS) {
      lastGcAt = Date.now();
      collectGarbageOf(env);
    }
    await resumeDeadRuns(env);
    await resumeParkedRuns(env);
    if (checkPauses && (await settlePausedRepositories(env)) !== "clear") {
      await sleep(PAUSE_POLL_INTERVAL_MS);
      continue;
    }
    checkPauses = false;
    if (Date.now() - lastParkedCheckAt >= PARKED_POLL_INTERVAL_MS) {
      lastParkedCheckAt = Date.now();
      await rejectParkedSpecs(env);
    }
    const claimed = await claimNext(env, api, backlog);
    if (claimed) {
      await handleClaim(env, api, claimed);
      checkPauses = true;
    } else {
      await sleep(CLAIM_POLL_INTERVAL_MS);
    }
  }
}

// While a repository is paused nothing is claimed, so every waiting issue stays queued. Claims are not filtered by repository, so one paused repository holds the whole queue.
async function settlePausedRepositories(env: FactoryEnv): Promise<PauseState> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    const paused = parkedRunsFor(db, "repository_paused");
    let state: PauseState = "clear";
    for (const repoUrl of env.repos) {
      const repoState = await settleRepository(env, repoUrl, paused.filter((run) => run.repoUrl === repoUrl).map((run) => run.id));
      if (repoState !== "clear") state = repoState;
    }
    return state;
  } finally {
    db.close();
  }
}

async function settleRepository(env: FactoryEnv, repoUrl: string, pausedRunIds: string[]): Promise<PauseState> {
  const config = readConfig(env, repoUrl);
  if (!config) return pausedRunIds.length > 0 ? "waiting" : "clear";
  if (config.paused) return "waiting";
  const [oldest] = pausedRunIds;
  if (!oldest) return "clear";
  log(`resuming paused run ${oldest}`);
  await resumeInProcess(oldest);
  return "resumed";
}

export function collectGarbageOf(env: FactoryEnv): string[] {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    return collectGarbage(env.home, db);
  } finally {
    db.close();
  }
}

async function rejectParkedSpecs(env: FactoryEnv): Promise<void> {
  try {
    await rejectCanceledSpecReviews(env);
  } catch (error) {
    log(`checking parked spec reviews failed: ${(error as Error).message}`);
  }
}

// Claims are handed out oldest first, so while a run is parked the daemon claims every waiting request to find the answer that goes first.
async function claimNext(env: FactoryEnv, api: TrackerApi, backlog: ClaimBacklog): Promise<ClaimedRun | null> {
  const parked = parkedIssueIds(env);
  const drain = parked.size > 0;
  if (drain || backlog.size === 0) {
    do {
      const claimed = await claimOne(api);
      if (!claimed) break;
      backlog.add(claimed);
    } while (drain && backlog.size < CLAIM_BACKLOG_LIMIT);
  }
  return backlog.take(parked) ?? null;
}

async function claimOne(api: TrackerApi): Promise<ClaimedRun | null> {
  try {
    return await api.claim();
  } catch (error) {
    log(`claim failed: ${(error as Error).message}`);
    return null;
  }
}

async function handleClaim(env: FactoryEnv, api: TrackerApi, run: ClaimedRun): Promise<void> {
  log(`claimed agent run ${run.id} (${run.issueIdentifier ?? "no issue"}), attempt ${run.attempts}`);
  const failure = await superviseRunProcess(env, api, run).catch((error: Error) => error.message);
  if (!failure) return;
  log(failure);
  try {
    await api.postResult(run.id, run.attempts, { status: "failed", error: failure, usage: NO_USAGE });
  } catch (error) {
    log(`posting the agent run result failed: ${(error as Error).message}`);
  }
}

// Returns why the agent run is still open after the run process ended; undefined when the run process ended it.
async function superviseRunProcess(env: FactoryEnv, api: TrackerApi, run: ClaimedRun): Promise<string | undefined> {
  if (run.issueId === null || run.issueIdentifier === null) return "the agent run has no issue; the factory runs only delegated requests";
  const repoUrl = findRepository(env, projectKeyOf(run.issueIdentifier));
  const parked = parkedRunOf(env, run.issueId);
  if (parked?.parkingAgentRunId === run.id) return endParkingClaim(api, run);
  const args = parked ? resumeProcessArgs(parked.id, run, run.issueId) : runProcessArgs(repoUrl, run, run.issueId, run.issueIdentifier);
  const result = await startProcess(process.execPath, args, {
    env: stringEnv(process.env),
    timeoutMs: RUN_PROCESS_TIMEOUT_MS,
    onStderrLine: (line) => console.error(line),
  }).result;
  if ((await api.runStatus(run.id)) !== "running") return undefined;
  await resumeDeadRuns(env);
  if ((await api.runStatus(run.id)) !== "running") return undefined;
  return `the run process ended (exit code ${result.code}) without ending the agent run:\n${tail(result.stderr, FAILURE_TAIL_CHARS)}`;
}

// The agent run that parked a run is not the requester's answer: it is back in the queue only because its result post failed.
async function endParkingClaim(api: TrackerApi, run: ClaimedRun): Promise<undefined> {
  log(`agent run ${run.id} parked its run and is not an answer; ending it again`);
  await api.postResult(run.id, run.attempts, { status: "success", output: PARKING_CLAIM_OUTPUT, usage: NO_USAGE });
  return undefined;
}

function runProcessArgs(repoUrl: string, run: ClaimedRun, issueId: number, issueIdentifier: string): string[] {
  return [
    CLI_ENTRY, "run",
    "--repo", repoUrl,
    "--request", issueIdentifier,
    "--agent-run", String(run.id),
    "--attempt", String(run.attempts),
    "--issue-id", String(issueId),
  ];
}

function resumeProcessArgs(runId: string, run: ClaimedRun, issueId: number): string[] {
  return [CLI_ENTRY, "resume", runId, "--agent-run", String(run.id), "--attempt", String(run.attempts), "--issue-id", String(issueId)];
}

function parkedRunOf(env: FactoryEnv, issueId: number): ParkedRun | undefined {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    return parkedRuns(db).find((run) => run.issueId === issueId);
  } finally {
    db.close();
  }
}

function findRepository(env: FactoryEnv, projectKey: string): string {
  const repoUrl = repositoryByProject.get(projectKey) ?? refreshRepositoryMap(env).get(projectKey);
  if (!repoUrl) throw new Error(`no repository in FACTORY_REPOS has tracker_project ${projectKey}`);
  return repoUrl;
}

function refreshRepositoryMap(env: FactoryEnv): Map<string, string> {
  repositoryByProject.clear();
  for (const repoUrl of env.repos) {
    const project = readConfig(env, repoUrl)?.tracker_project;
    if (project) repositoryByProject.set(project, repoUrl);
  }
  return repositoryByProject;
}

function readConfig(env: FactoryEnv, repoUrl: string): FactoryConfig | undefined {
  try {
    return readRepositoryConfig(deployKeySshCommand(deployKeyPath(env.home, repoUrl)), repoUrl);
  } catch (error) {
    log(`could not read the factory config of ${repoUrl}: ${(error as Error).message}`);
    return undefined;
  }
}
