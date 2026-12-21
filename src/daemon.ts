import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CONFIG_PATH, parseFactoryConfig } from "./config.ts";
import type { FactoryEnv } from "./env.ts";
import { deployKeySshCommand, git } from "./git.ts";
import { FAILURE_TAIL_CHARS } from "./limits.ts";
import { log, tail } from "./log.ts";
import { REPO_ROOT } from "./paths.ts";
import { startProcess } from "./process.ts";
import { deployKeyPath } from "./run.ts";
import { TrackerApi, type ClaimedRun } from "./tracker/api.ts";
import { CLAIM_POLL_INTERVAL_MS, RUN_PROCESS_TIMEOUT_MS } from "./tracker/constants.ts";

const CLI_ENTRY = join(REPO_ROOT, "src", "cli.ts");
const NO_USAGE = { inputTokens: 0, outputTokens: 0 };

export async function runDaemon(env: FactoryEnv): Promise<never> {
  if (!env.planUrl || !env.planAgentApiKey) throw new Error("PLAN_URL and PLAN_AGENT_API_KEY are needed to run the daemon (see .env.example)");
  const api = new TrackerApi(env.planUrl, env.planAgentApiKey);
  log("daemon: waiting for requests delegated to the factory user");
  for (;;) {
    const claimed = await claimNext(api);
    if (claimed) await handleClaim(env, api, claimed);
    else await sleep(CLAIM_POLL_INTERVAL_MS);
  }
}

async function claimNext(api: TrackerApi): Promise<ClaimedRun | null> {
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
  const result = await startProcess(process.execPath, runProcessArgs(repoUrl, run, run.issueId, run.issueIdentifier), {
    env: stringEnv(process.env),
    timeoutMs: RUN_PROCESS_TIMEOUT_MS,
    onStderrLine: (line) => console.error(line),
  }).result;
  if ((await api.runStatus(run.id)) !== "running") return undefined;
  return `the run process ended (exit code ${result.code}) without ending the agent run:\n${tail(result.stderr, FAILURE_TAIL_CHARS)}`;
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

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function projectKeyOf(issueIdentifier: string): string {
  return issueIdentifier.slice(0, issueIdentifier.lastIndexOf("-"));
}

function findRepository(env: FactoryEnv, projectKey: string): string {
  for (const repoUrl of env.repos) {
    if (trackerProjectOf(env, repoUrl) === projectKey) return repoUrl;
  }
  throw new Error(`no repository in FACTORY_REPOS has tracker_project ${projectKey}`);
}

function trackerProjectOf(env: FactoryEnv, repoUrl: string): string | undefined {
  const scratch = mkdtempSync(join(tmpdir(), "egf-config-"));
  try {
    const context = { cwd: scratch, sshCommand: deployKeySshCommand(deployKeyPath(env.home, repoUrl)) };
    git(context, ["clone", "--depth", "1", "--", repoUrl, "checkout"], { network: true });
    return parseFactoryConfig(readFileSync(join(scratch, "checkout", CONFIG_PATH), "utf8")).tracker_project;
  } catch (error) {
    log(`could not read the factory config of ${repoUrl}: ${(error as Error).message}`);
    return undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
