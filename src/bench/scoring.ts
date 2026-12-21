import type { BenchConfiguration, Family } from "./candidates.ts";
import {
  CODE_CLEAN_BLOCK_RATE_MAX, CODE_MISS_RATE_MAX, PASS_RATE_WINDOW, PERCENT, PLAN_CATCH_RATE_MIN, PLAN_CLEAN_FLAG_RATE_MAX, RATE_EPSILON,
} from "./limits.ts";
import type { RunRecord, TaskKind } from "./records.ts";

export type ConfigurationStatus = "complete" | "over budget" | "incomplete";

export interface ReviewTally {
  runs: number;
  costUsd: number;
  defects: number;
  caught: number;
  cleanRuns: number;
  cleanRaised: number;
}

export interface ConfigurationSummary {
  key: string;
  family: Family;
  candidate: string;
  reference: boolean;
  status: ConfigurationStatus;
  runs: number;
  costUsd: number;
  implement: { runs: number; passed: number; costUsd: number };
  planReview: ReviewTally;
  codeReview: ReviewTally;
}

export interface Verdict {
  winner?: string;
  reason: string;
}

export interface SummaryPlan {
  expectedRuns: Record<string, number>;
  shareUsd: number;
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const rate = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

export function summarize(records: readonly RunRecord[], configurations: readonly BenchConfiguration[], plan: SummaryPlan): ConfigurationSummary[] {
  return configurations.map((configuration) => {
    const own = records.filter((record) => record.config === configuration.key);
    const costUsd = sum(own.map((record) => record.costUsd));
    return {
      key: configuration.key,
      family: configuration.family,
      candidate: configuration.candidate.id,
      reference: configuration.candidate.reference,
      status: statusOf(own.length, costUsd, plan.expectedRuns[configuration.key] ?? 0, plan.shareUsd),
      runs: own.length,
      costUsd,
      implement: implementTally(own),
      planReview: reviewTally(own, "plan-review"),
      codeReview: reviewTally(own, "code-review"),
    };
  });
}

function statusOf(runs: number, costUsd: number, expected: number, shareUsd: number): ConfigurationStatus {
  if (runs >= expected) return "complete";
  return costUsd >= shareUsd ? "over budget" : "incomplete";
}

function implementTally(records: readonly RunRecord[]) {
  const own = records.filter((record) => record.kind === "implement");
  return { runs: own.length, passed: own.filter((record) => record.passed).length, costUsd: sum(own.map((record) => record.costUsd)) };
}

function reviewTally(records: readonly RunRecord[], kind: TaskKind): ReviewTally {
  const own = records.filter((record) => record.kind === kind);
  const clean = own.filter((record) => record.defects === 0);
  return {
    runs: own.length,
    costUsd: sum(own.map((record) => record.costUsd)),
    defects: sum(own.map((record) => record.defects ?? 0)),
    caught: sum(own.map((record) => record.caught ?? 0)),
    cleanRuns: clean.length,
    cleanRaised: clean.filter((record) => record.raised).length,
  };
}

const passRate = (summary: ConfigurationSummary) => rate(summary.implement.passed, summary.implement.runs);
const costPerPassed = (summary: ConfigurationSummary) => (summary.implement.passed === 0 ? Infinity : summary.implement.costUsd / summary.implement.passed);
const catchRate = (tally: ReviewTally) => rate(tally.caught, tally.defects);
const missRate = (tally: ReviewTally) => 1 - catchRate(tally);
const cleanRaisedRate = (tally: ReviewTally) => rate(tally.cleanRaised, tally.cleanRuns);
const costPerRun = (tally: ReviewTally) => (tally.runs === 0 ? Infinity : tally.costUsd / tally.runs);

function cheapest(qualified: ConfigurationSummary[], cost: (summary: ConfigurationSummary) => number): ConfigurationSummary | undefined {
  return qualified.reduce<ConfigurationSummary | undefined>((best, summary) => (best === undefined || cost(summary) < cost(best) ? summary : best), undefined);
}

export function implementerWinner(summaries: readonly ConfigurationSummary[]): Verdict {
  const finished = summaries.filter((summary) => summary.status === "complete");
  const reference = finished.find((summary) => summary.reference);
  if (!reference) return { reason: "the reference did not finish its runs" };
  const floor = passRate(reference) - PASS_RATE_WINDOW - RATE_EPSILON;
  const qualified = finished.filter((summary) => passRate(summary) >= floor && summary.implement.passed > 0);
  const winner = cheapest(qualified, costPerPassed);
  if (!winner) return { reason: "no configuration passed a task" };
  return { winner: winner.candidate, reason: `${percent(passRate(winner))} passed, $${costPerPassed(winner).toFixed(3)} per passed task; the reference passed ${percent(passRate(reference))}` };
}

export function planReviewWinner(summaries: readonly ConfigurationSummary[]): Verdict {
  const qualified = summaries.filter((summary) => summary.status === "complete").filter(({ planReview }) => {
    return catchRate(planReview) >= PLAN_CATCH_RATE_MIN - RATE_EPSILON && cleanRaisedRate(planReview) <= PLAN_CLEAN_FLAG_RATE_MAX + RATE_EPSILON;
  });
  const winner = cheapest(qualified, (summary) => costPerRun(summary.planReview));
  if (!winner) return { reason: `no configuration catches ${percent(PLAN_CATCH_RATE_MIN)} of seeded defects and flags at most ${percent(PLAN_CLEAN_FLAG_RATE_MAX)} of clean task lists` };
  const { planReview } = winner;
  return { winner: winner.candidate, reason: `caught ${percent(catchRate(planReview))}, flagged ${percent(cleanRaisedRate(planReview))} of clean lists, $${costPerRun(planReview).toFixed(3)} per review` };
}

export function codeReviewWinner(summaries: readonly ConfigurationSummary[]): Verdict {
  const qualified = summaries.filter((summary) => summary.status === "complete").filter(({ codeReview }) => {
    return missRate(codeReview) <= CODE_MISS_RATE_MAX + RATE_EPSILON && cleanRaisedRate(codeReview) <= CODE_CLEAN_BLOCK_RATE_MAX + RATE_EPSILON;
  });
  const winner = cheapest(qualified, (summary) => costPerRun(summary.codeReview));
  if (!winner) return { reason: `no configuration misses at most ${percent(CODE_MISS_RATE_MAX)} of seeded defects and blocks at most ${percent(CODE_CLEAN_BLOCK_RATE_MAX)} of clean changes: move reviewers up a model tier` };
  const { codeReview } = winner;
  return { winner: winner.candidate, reason: `missed ${percent(missRate(codeReview))}, blocked ${percent(cleanRaisedRate(codeReview))} of clean changes, $${costPerRun(codeReview).toFixed(3)} per trio` };
}

export function renderResults(summaries: readonly ConfigurationSummary[]): string {
  const implementers = summaries.filter((summary) => summary.family === "implementer");
  const reviewers = summaries.filter((summary) => summary.family === "reviewer");
  const implementer = implementerWinner(implementers);
  const plan = planReviewWinner(reviewers);
  const code = codeReviewWinner(reviewers);
  return [
    "# Goldfish bench results",
    "",
    "| Family | Candidate | Status | Runs | Cost | Result |",
    "|---|---|---|---|---|---|",
    ...summaries.map(resultRow),
    "",
    "## Winners",
    "",
    `- Implementers: ${winnerLine(implementer)}`,
    `- Plan reviewers: ${winnerLine(plan)}`,
    `- Code reviewers: ${winnerLine(code)}`,
    "",
  ].join("\n");
}

function winnerLine(verdict: Verdict): string {
  return verdict.winner ? `${verdict.winner} (${verdict.reason})` : `none (${verdict.reason})`;
}

function resultRow(summary: ConfigurationSummary): string {
  const result = summary.family === "implementer" ? implementerResult(summary) : reviewerResult(summary);
  return `| ${summary.family} | ${summary.candidate}${summary.reference ? " (reference)" : ""} | ${summary.status} | ${summary.runs} | $${summary.costUsd.toFixed(2)} | ${result} |`;
}

function implementerResult(summary: ConfigurationSummary): string {
  return `passed ${percent(passRate(summary))}, $${costPerPassed(summary).toFixed(3)} per passed task`;
}

function reviewerResult({ planReview, codeReview }: ConfigurationSummary): string {
  const plan = `plan: caught ${percent(catchRate(planReview))}, clean flagged ${percent(cleanRaisedRate(planReview))}`;
  const code = `code: missed ${percent(missRate(codeReview))}, clean blocked ${percent(cleanRaisedRate(codeReview))}`;
  return `${plan}; ${code}`;
}

function percent(value: number): string {
  return `${Math.round(value * PERCENT)}%`;
}
