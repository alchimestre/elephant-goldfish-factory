import type { BenchConfiguration, Family } from "./candidates.ts";
import {
  CODE_CLEAN_BLOCK_RATE_MAX, CODE_MISS_RATE_MAX, PASS_RATE_WINDOW, PERCENT, PLAN_CATCH_RATE_MIN, PLAN_CLEAN_FLAG_RATE_MAX, RATE_EPSILON,
} from "./limits.ts";
import type { RunRecord, TaskKind } from "./records.ts";

export type ConfigurationStatus = "complete" | "over budget" | "incomplete";

export interface TurnStats {
  meanTurns: number;
  maxTurns: number;
}

export interface ReviewTally extends TurnStats {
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
  implement: TurnStats & { runs: number; passed: number; costUsd: number };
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
  return { runs: own.length, passed: own.filter((record) => record.passed).length, costUsd: sum(own.map((record) => record.costUsd)), ...turnStats(own) };
}

function turnStats(records: readonly RunRecord[]): TurnStats {
  const turns = records.map((record) => record.maxTurns ?? 0);
  return { meanTurns: rate(sum(turns), turns.length), maxTurns: Math.max(0, ...turns) };
}

function reviewTally(records: readonly RunRecord[], kind: TaskKind): ReviewTally {
  const own = records.filter((record) => record.kind === kind);
  const clean = own.filter((record) => record.defects === 0);
  return {
    runs: own.length,
    ...turnStats(own),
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
  return [
    "# Goldfish bench results",
    "",
    "Turns are the mean and the maximum, per run, of the turns of the run's longest session. A code-review run is a trio.",
    "",
    "## Implementers",
    "",
    "| Candidate | Status | Runs | Pass rate | Cost | Cost per passed task | Turns |",
    "|---|---|---|---|---|---|---|",
    ...implementers.map(implementerRow),
    "",
    "## Plan reviewers",
    "",
    "| Candidate | Status | Runs | Defect recall | Clean lists flagged | Cost per review | Turns |",
    "|---|---|---|---|---|---|---|",
    ...reviewers.map((summary) => reviewerRow(summary, "plan-review")),
    "",
    "## Code reviewers",
    "",
    "| Candidate | Status | Runs | Defects missed | Clean changes blocked | Cost per trio | Turns |",
    "|---|---|---|---|---|---|---|",
    ...reviewers.map((summary) => reviewerRow(summary, "code-review")),
    "",
    "## Winners",
    "",
    `- Implementers: ${winnerLine(implementerWinner(implementers))}`,
    `- Plan reviewers: ${winnerLine(planReviewWinner(reviewers))}`,
    `- Code reviewers: ${winnerLine(codeReviewWinner(reviewers))}`,
    "",
  ].join("\n");
}

function winnerLine(verdict: Verdict): string {
  return verdict.winner ? `${verdict.winner} (${verdict.reason})` : `none (${verdict.reason})`;
}

const candidateName = (summary: ConfigurationSummary) => `${summary.candidate}${summary.reference ? " (reference)" : ""}`;
const turnsCell = ({ meanTurns, maxTurns }: TurnStats) => `${meanTurns.toFixed(1)} / ${maxTurns}`;

function implementerRow(summary: ConfigurationSummary): string {
  const { implement } = summary;
  const cells = [candidateName(summary), summary.status, implement.runs, percent(passRate(summary)), `$${implement.costUsd.toFixed(2)}`, `$${costPerPassed(summary).toFixed(3)}`, turnsCell(implement)];
  return `| ${cells.join(" | ")} |`;
}

function reviewerRow(summary: ConfigurationSummary, kind: "plan-review" | "code-review"): string {
  const tally = kind === "plan-review" ? summary.planReview : summary.codeReview;
  const outcome = kind === "plan-review" ? percent(catchRate(tally)) : percent(missRate(tally));
  const cells = [candidateName(summary), summary.status, tally.runs, outcome, percent(cleanRaisedRate(tally)), `$${costPerRun(tally).toFixed(3)}`, turnsCell(tally)];
  return `| ${cells.join(" | ")} |`;
}

function percent(value: number): string {
  return `${Math.round(value * PERCENT)}%`;
}
