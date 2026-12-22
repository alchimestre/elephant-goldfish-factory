import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureImage } from "../container.ts";
import type { FactoryEnv } from "../env.ts";
import { PiHarness } from "../harness/pi.ts";
import { CONFINE_EXTENSION } from "../paths.ts";
import { JSON_INDENT } from "../text.ts";
import { benchConfigurations, KINDS_BY_FAMILY, type BenchConfiguration, type Family } from "./candidates.ts";
import { benchHome, checkoutFixture } from "./fixture.ts";
import { BENCH_PARALLEL_CONFIGURATIONS, BENCH_REPETITIONS, FIRST_REPETITION, PILOT_FILE, PILOT_RUN_CAP_USD, RESULTS_FILE } from "./limits.ts";
import { appendRecord, readRecords, type RunRecord } from "./records.ts";
import { runTask, type BenchEnv, type BenchTask } from "./run-task.ts";
import { deriveSessionLimits, type SessionLimits } from "./session-limits.ts";
import { renderResults, summarize, type SummaryPlan } from "./scoring.ts";
import { configurationShareUsd, CostCap, estimateBudget, remainingShareUsd, type BudgetEstimate } from "./spend.ts";
import { currentStamp, writeStamp } from "./stale.ts";
import type { TaskSet } from "./task-set.ts";

export interface PilotReport extends BudgetEstimate {
  sessionLimits: SessionLimits;
  runs: RunRecord[];
}

export function tasksFor(set: TaskSet, family: Family): BenchTask[] {
  if (family === "implementer") return set.implementer_tasks.map((task) => ({ kind: "implement", task }));
  return [
    ...set.plan_review_tasks.map((task): BenchTask => ({ kind: "plan-review", task })),
    ...set.code_review_tasks.map((task): BenchTask => ({ kind: "code-review", task })),
  ];
}

// The first task of each kind: the set lists seeded-defect items before clean ones.
export function pilotTasks(set: TaskSet, family: Family): BenchTask[] {
  const all = tasksFor(set, family);
  return KINDS_BY_FAMILY[family].map((kind) => all.find((item) => item.kind === kind)!);
}

export async function runPilot(env: FactoryEnv, set: TaskSet): Promise<PilotReport> {
  const bench = await openBench(env, set);
  const runs: RunRecord[] = [];
  await pool(benchConfigurations(), BENCH_PARALLEL_CONFIGURATIONS, async (configuration) => {
    for (const item of pilotTasks(set, configuration.family)) {
      runs.push(await runTask(bench, configuration, item, FIRST_REPETITION, new CostCap(PILOT_RUN_CAP_USD)));
    }
  });
  const counts = { implement: set.implementer_tasks.length, "plan-review": set.plan_review_tasks.length, "code-review": set.code_review_tasks.length };
  const report = { sessionLimits: deriveSessionLimits(runs), runs, ...estimateBudget(runs, counts, BENCH_REPETITIONS) };
  writeFileSync(PILOT_FILE, `${JSON.stringify(report, null, JSON_INDENT)}\n`);
  return report;
}

export async function runFullBench(env: FactoryEnv, set: TaskSet, budgetUsd: number): Promise<string> {
  const stamp = currentStamp();
  const bench = await openBench(env, set);
  const file = join(benchHome(env), `runs-v${set.version}-pi${stamp.pi_version}.jsonl`);
  const records = readRecords(file);
  const configurations = benchConfigurations();
  const plan: SummaryPlan = {
    expectedRuns: Object.fromEntries(configurations.map((configuration) => [configuration.key, tasksFor(set, configuration.family).length * BENCH_REPETITIONS])),
    shareUsd: configurationShareUsd(budgetUsd, configurations.length),
  };
  await pool(configurations, BENCH_PARALLEL_CONFIGURATIONS, (configuration) => runConfiguration(bench, configuration, tasksFor(set, configuration.family), plan, { records, file }));
  const summaries = summarize(records, configurations, plan);
  const results = renderResults(summaries);
  writeFileSync(RESULTS_FILE, results);
  if (summaries.every((summary) => summary.status !== "incomplete")) writeStamp(stamp);
  return results;
}

// Repetition by repetition, so a configuration that runs out of budget still has whole repetitions behind it.
async function runConfiguration(bench: BenchEnv, configuration: BenchConfiguration, tasks: BenchTask[], plan: SummaryPlan, store: { records: RunRecord[]; file: string }): Promise<void> {
  const own = () => store.records.filter((record) => record.config === configuration.key);
  const remainingUsd = () => remainingShareUsd(store.records, configuration.key, plan.shareUsd);
  for (let rep = FIRST_REPETITION; rep <= BENCH_REPETITIONS; rep += 1) {
    for (const item of tasks) {
      if (own().some((record) => record.task === item.task.id && record.rep === rep)) continue;
      if (remainingUsd() <= 0) return;
      const record = await runTask(bench, configuration, item, rep, new CostCap(remainingUsd()));
      appendRecord(store.file, record);
      store.records.push(record);
    }
  }
}

async function openBench(env: FactoryEnv, set: TaskSet): Promise<BenchEnv> {
  const root = benchHome(env);
  const workRoot = join(root, "work");
  rmSync(workRoot, { recursive: true, force: true });
  mkdirSync(workRoot, { recursive: true });
  const fixture = checkoutFixture(env, set.fixture.repo, join(root, "fixture"), set.fixture.commit);
  await ensureImage(fixture.config.sandbox_image);
  const pi = new PiHarness({ agentDir: join(env.home, "pi-agent"), confineExtension: CONFINE_EXTENSION });
  return { token: env.anthropicToken, fixture, pi, workRoot };
}

async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
}
