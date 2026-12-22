#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runBenchCommand } from "./bench/command.ts";
import { warnIfBenchStale } from "./bench/stale.ts";
import { assertRepoListed, loadDotEnv, readFactoryEnv } from "./env.ts";
import { collectGarbageOf, runDaemon } from "./daemon.ts";
import { runShutdownHooks } from "./process.ts";
import { executeRun, resumeRun, type RunInput, type RunResult } from "./run.ts";

const WHOLE_NUMBER = /^\d+$/;
const USAGE = "usage: factory run --repo <git-ssh-url> --request <file-or-issue-key>\n       factory daemon\n       factory resume <run-id>\n       factory gc\n       factory bench draft --repo <git-ssh-url>\n       factory bench pilot\n       factory bench run --budget <usd>\n       factory bench status\n       factory bench hard <task>...";

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      request: { type: "string" },
      "agent-run": { type: "string" },
      attempt: { type: "string" },
      "issue-id": { type: "string" },
      budget: { type: "string" },
    },
  });
  loadDotEnv();
  if (positionals[0] === "bench") return runBenchCommand(positionals[1], { repo: values.repo, budget: values.budget, tasks: positionals.slice(2) });
  if (positionals[0] === "daemon" || positionals[0] === "run") warnIfBenchStale();
  if (positionals[0] === "daemon") return runDaemon(readFactoryEnv(process.env));
  if (positionals[0] === "gc") return runGc();
  if (positionals[0] === "resume" && positionals[1]) {
    const agentRun = values["agent-run"] ? agentRunFrom(values) : undefined;
    return printResult(await resumeRun(readFactoryEnv(process.env), positionals[1], agentRun));
  }
  if (positionals[0] !== "run" || !values.repo || !values.request) {
    console.error(USAGE);
    return 2;
  }
  const env = readFactoryEnv(process.env);
  assertRepoListed(values.repo, env.repos);
  const input: RunInput = { repoUrl: values.repo, requestArgument: values.request, env };
  if (values["agent-run"]) input.agentRun = agentRunFrom(values);
  return printResult(await executeRun(input));
}

function printResult(result: RunResult): number {
  console.log(JSON.stringify(result, null, 2));
  return result.status === "merged" || result.status === "parked" ? 0 : 1;
}

function runGc(): number {
  const cleaned = collectGarbageOf(readFactoryEnv(process.env));
  console.log(`removed the worktree and sessions of ${cleaned.length} run(s)`);
  return 0;
}

function agentRunFrom(values: Record<string, string | boolean | undefined>): NonNullable<RunInput["agentRun"]> {
  const given = [values["agent-run"], values.attempt, values["issue-id"]];
  if (!given.every((value) => typeof value === "string" && WHOLE_NUMBER.test(value))) throw new Error("--agent-run needs --attempt and --issue-id as whole numbers");
  const [id, attempt, issueId] = given.map(Number);
  return { id: id!, attempt: attempt!, issueId: issueId! };
}

const SIGNAL_EXIT_CODE = 130;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    runShutdownHooks();
    process.exit(SIGNAL_EXIT_CODE);
  });
}

const exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  return 1;
});
process.exit(exitCode);
