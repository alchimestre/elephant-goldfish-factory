import { existsSync } from "node:fs";
import { assertRepoListed, readFactoryEnv } from "../env.ts";
import { draftTaskSet } from "./draft.ts";
import { PILOT_FILE, TASK_SET_FILE } from "./limits.ts";
import { runFullBench, runPilot } from "./orchestrate.ts";
import { runHardTasks } from "./hard.ts";
import { benchStaleReasons } from "./stale.ts";
import { assertApproved, readTaskSet, summarizeTaskSet } from "./task-set.ts";

const BENCH_USAGE = "usage: factory bench draft --repo <git-ssh-url> | pilot | run --budget <usd> | status | hard <task>...";

export interface BenchOptions {
  repo?: string;
  budget?: string;
  tasks?: string[];
}

export async function runBenchCommand(subcommand: string | undefined, options: BenchOptions): Promise<number> {
  if (subcommand === "status") return printStatus();
  if (subcommand === "draft") return draft(options.repo);
  if (subcommand === "pilot") return pilot();
  if (subcommand === "run") return fullBench(options.budget);
  if (subcommand === "hard") return hard(options.tasks ?? []);
  console.error(BENCH_USAGE);
  return 2;
}

function printStatus(): number {
  const reasons = benchStaleReasons();
  console.log(reasons.length === 0 ? "the goldfish bench is current" : reasons.map((reason) => `stale: ${reason}`).join("\n"));
  return reasons.length === 0 ? 0 : 1;
}

async function hard(tasks: string[]): Promise<number> {
  const results = await runHardTasks(readFactoryEnv(process.env), tasks);
  console.table(results, ["task", "status", "resolved", "costUsd", "minutes", "runId"]);
  return 0;
}

async function draft(repo: string | undefined): Promise<number> {
  if (!repo) throw new Error("bench draft needs --repo <git-ssh-url>");
  const env = readFactoryEnv(process.env);
  assertRepoListed(repo, env.repos);
  const set = await draftTaskSet(env, repo);
  console.log(`drafted ${TASK_SET_FILE}\n${summarizeTaskSet(set).join("\n")}\nReview it; to approve, set approved: true and commit.`);
  return 0;
}

async function pilot(): Promise<number> {
  const set = readTaskSet();
  assertApproved(set);
  const report = await runPilot(readFactoryEnv(process.env), set);
  const lines = Object.entries(report.perConfigurationUsd).map(([key, usd]) => `${key}: $${usd.toFixed(2)}`);
  console.log(`${lines.join("\n")}\nprojected total: $${report.totalUsd.toFixed(2)}\nproposed bench budget: $${report.budgetUsd.toFixed(2)}; approve it with: factory bench run --budget <usd>`);
  return 0;
}

async function fullBench(budget: string | undefined): Promise<number> {
  const budgetUsd = Number(budget);
  if (!budget || !Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new Error("bench run needs --budget <usd>, the budget the operator approved after the pilot");
  if (!existsSync(PILOT_FILE)) throw new Error("run `factory bench pilot` first: its measured cost sets the budget");
  const set = readTaskSet();
  assertApproved(set);
  console.log(await runFullBench(readFactoryEnv(process.env), set, budgetUsd));
  return 0;
}
