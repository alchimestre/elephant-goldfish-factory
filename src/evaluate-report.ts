import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeCheck } from "./code-checks.ts";
import { CODE_REVIEWERS } from "./limits.ts";
import type { CheckVerdict } from "./review.ts";

export const EVALUATE_REPORT_FILE = "evaluate-report.md";
const REVIEWS_FILE = "evaluate-reviews.json";

export interface ReviewerResult {
  reviewer: number;
  checks?: CheckVerdict[];
  failure?: string;
}

export interface EvaluateReport {
  passed: boolean;
  summary: string;
  codeChecks: CodeCheck[];
  reviews: ReviewerResult[];
}

export function buildReport(codeChecks: CodeCheck[], reviews: ReviewerResult[]): EvaluateReport {
  const blockers = [...codeChecks.filter((check) => check.problems.length > 0).map(codeCheckLine), ...reviews.flatMap(reviewBlockers)];
  const reviewsMissing = blockers.length === 0 && reviews.length < CODE_REVIEWERS;
  if (reviewsMissing) blockers.push("the code reviewers did not run");
  return { passed: blockers.length === 0, summary: blockers.join("\n"), codeChecks, reviews };
}

export function renderReport(report: EvaluateReport): string {
  const lines = [`# Evaluate report: ${report.passed ? "passed" : "blocked"}`, "", "## Code checks", ""];
  for (const check of report.codeChecks) {
    lines.push(`- ${check.name}: ${check.problems.length === 0 ? "pass" : "FAIL"}`);
    check.problems.forEach((problem) => lines.push(`  - ${problem}`));
  }
  lines.push("", "## Code reviewers", "");
  if (report.reviews.length === 0) lines.push("Not run: a code check failed.");
  report.reviews.forEach((review) => lines.push(...renderReview(review)));
  return `${lines.join("\n")}\n`;
}

export function saveReviews(runDir: string, reviews: ReviewerResult[]): void {
  writeFileSync(join(runDir, REVIEWS_FILE), JSON.stringify(reviews));
}

export function loadReviews(runDir: string): ReviewerResult[] | undefined {
  const path = join(runDir, REVIEWS_FILE);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ReviewerResult[]) : undefined;
}

export function writeReport(runDir: string, report: EvaluateReport): void {
  writeFileSync(join(runDir, EVALUATE_REPORT_FILE), renderReport(report));
}

function codeCheckLine(check: CodeCheck): string {
  return `${check.name} failed: ${check.problems.join("; ")}`;
}

function reviewBlockers(review: ReviewerResult): string[] {
  if (!review.checks) return [`reviewer ${review.reviewer} gave no usable verdict: ${review.failure}`];
  return review.checks.filter((check) => !check.met).map((check) => `reviewer ${review.reviewer} marked ${check.id} unmet: ${check.note}`);
}

function renderReview(review: ReviewerResult): string[] {
  if (!review.checks) return [`- Reviewer ${review.reviewer}: no usable verdict: ${review.failure}`];
  const lines = [`- Reviewer ${review.reviewer}:`];
  for (const check of review.checks) {
    const detail = check.met ? check.evidence : check.note;
    lines.push(`  - ${check.id}: ${check.met ? "met" : "UNMET"} (${detail})`);
  }
  return lines;
}
