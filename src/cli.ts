#!/usr/bin/env node
import { parseArgs } from "node:util";
import { assertRepoListed, loadDotEnv, readFactoryEnv } from "./env.ts";
import { runDaemon } from "./daemon.ts";
import { runShutdownHooks } from "./process.ts";
import { executeRun, type RunInput } from "./run.ts";

const USAGE = "usage: factory run --repo <git-ssh-url> --request <file-or-issue-key>\n       factory daemon";

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      request: { type: "string" },
      "agent-run": { type: "string" },
      attempt: { type: "string" },
      "issue-id": { type: "string" },
    },
  });
  loadDotEnv();
  if (positionals[0] === "daemon") return runDaemon(readFactoryEnv(process.env));
  if (positionals[0] !== "run" || !values.repo || !values.request) {
    console.error(USAGE);
    return 2;
  }
  const env = readFactoryEnv(process.env);
  assertRepoListed(values.repo, env.repos);
  const input: RunInput = { repoUrl: values.repo, requestArgument: values.request, env };
  if (values["agent-run"]) input.agentRun = agentRunFrom(values);
  const result = await executeRun(input);
  console.log(JSON.stringify(result, null, 2));
  return result.status === "merged" ? 0 : 1;
}

function agentRunFrom(values: Record<string, string | boolean | undefined>): NonNullable<RunInput["agentRun"]> {
  const id = Number(values["agent-run"]);
  const attempt = Number(values.attempt);
  const issueId = Number(values["issue-id"]);
  if (![id, attempt, issueId].every(Number.isInteger)) throw new Error("--agent-run needs --attempt and --issue-id as whole numbers");
  return { id, attempt, issueId };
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
