#!/usr/bin/env node
import { parseArgs } from "node:util";
import { assertRepoListed, loadDotEnv, readFactoryEnv } from "./env.ts";
import { runShutdownHooks } from "./process.ts";
import { executeRun } from "./run.ts";

const USAGE = "usage: factory run --repo <git-ssh-url> --request <file-or-issue-key>";

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { repo: { type: "string" }, request: { type: "string" } },
  });
  if (positionals[0] !== "run" || !values.repo || !values.request) {
    console.error(USAGE);
    return 2;
  }
  loadDotEnv();
  const env = readFactoryEnv(process.env);
  assertRepoListed(values.repo, env.repos);
  const result = await executeRun({ repoUrl: values.repo, requestArgument: values.request, env });
  console.log(JSON.stringify(result, null, 2));
  return result.status === "merged" ? 0 : 1;
}

const SIGNAL_EXIT_CODE = 130;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    runShutdownHooks();
    process.exit(SIGNAL_EXIT_CODE);
  });
}

process.exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  return 1;
});
