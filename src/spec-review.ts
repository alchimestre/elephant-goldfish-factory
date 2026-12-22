import { join } from "node:path";
import type { RunBase, RunContext } from "./context.ts";
import { FactoryDb } from "./db.ts";
import type { FactoryEnv } from "./env.ts";
import { GiveUpError, ParkedError } from "./errors.ts";
import { fastForwardToRemote, fetchBranch, filesChangedBetween, headSha, pushBranch, remoteBranchSha, resetTo, type GitContext } from "./git.ts";
import { CAP_LIMITS, RunCaps } from "./caps.ts";
import { log } from "./log.ts";
import { parkedRunsFor, RunState } from "./run-state.ts";
import { isCanceled, latestFeedId, moveToSpecReview, requesterCommentsSince, trackerApis, type TrackerApis } from "./tracker/review.ts";

const BEFORE_FIRST_FEED_ENTRY = 0;
const SPEC_REVIEW_PARKED = "the spec waits for review";
const REJECTED_MESSAGE = "the requester rejected the spec";
const REJECTED_POST = "The spec was rejected; the run ended. The branch is kept.";
const SPEC_EDITED_FEEDBACK = "The requester edited the spec on the run branch. Keep their edits and bring the rest of the spec in line with them.";

export type ResumeKind = "approval" | "revision";
export type Verdict = { kind: "approved" } | { kind: "revise"; feedback: string };

export interface ParkedRun {
  id: string;
  issueId: number;
  parkingAgentRunId: number;
}

export interface ReviewTarget {
  env: FactoryEnv;
  state: RunState;
  repoUrl: string;
  git: GitContext;
  branch: string;
}

// Returns "align" when the requester pushed to the branch while the run was running: their edits are taken in as a revision instead of being overwritten.
export async function awaitSpecApproval(context: RunContext, branch: string): Promise<"align" | undefined> {
  if (!context.config.align_gate || context.state.specApproved()) return undefined;
  if (pushBranch(context.git, context.repoUrl, branch, context.state.parkedSha()) === "diverged") return reviseFromBranch(context, branch);
  context.state.recordParkedSha(headSha(context.git));
  await moveToSpecReview(trackerApis(context.env), issueIdOf(context.state));
  log(`run ${context.id}: parked for spec review on ${branch}`);
  throw new ParkedError("align", "spec_review", SPEC_REVIEW_PARKED, { round: context.state.specRounds() });
}

type ReviewedRun = Pick<RunContext, "id" | "db" | "git" | "repoUrl" | "state">;

function reviseFromBranch(context: ReviewedRun, branch: string): "align" {
  fetchBranch(context.git, context.repoUrl, branch);
  assertOnlySpecEdited(context, "FETCH_HEAD");
  resetTo(context.git, "FETCH_HEAD", false);
  context.state.recordParkedSha(headSha(context.git));
  context.state.requestRevision(SPEC_EDITED_FEEDBACK);
  log(`run ${context.id}: the requester pushed to ${branch} while the run was running; revising from their branch`);
  return "align";
}

export function acceptRequesterEdits(context: ReviewedRun, branch: string): void {
  fastForwardToRemote(context.git, context.repoUrl, branch);
  assertOnlySpecEdited(context, headSha(context.git));
}

// The factory's deploy key merges whatever the branch holds, so what the requester pushed must be an edit of the spec and nothing else.
function assertOnlySpecEdited(context: ReviewedRun, tip: string): void {
  const parked = context.state.parkedSha();
  if (!parked) throw new GiveUpError("align", "the run recorded no parked commit to compare the requester's edits with");
  const specPath = context.db.getRun(context.id)?.specPath;
  const others = filesChangedBetween(context.git, parked, tip).filter((path) => path !== specPath);
  if (others.length > 0) throw new GiveUpError("align", `the requester's pushed commits change files other than the spec: ${others.join(", ")}`);
}

// A parked run keeps the first marker: a re-park after a crash must not move it past the requester's answer.
export async function recordSpecReviewMarker(base: RunBase): Promise<void> {
  if (base.state.specReviewMarker() !== undefined) return;
  base.state.recordSpecReviewMarker(await latestFeedId(trackerApis(base.env).reader, issueIdOf(base.state)));
}

export function assertRevisionRoundsLeft(state: RunState): void {
  if (new RunCaps(state).overspent("spec_review_rounds")) {
    throw new GiveUpError("align", `the requester asked for more than ${CAP_LIMITS.spec_review_rounds} spec revision rounds`);
  }
}

export function verdictOf(comments: readonly string[], specEdited: boolean): Verdict {
  if (comments.length === 0 && !specEdited) return { kind: "approved" };
  const feedback = [...comments, ...(specEdited ? [SPEC_EDITED_FEEDBACK] : [])].join("\n\n");
  return { kind: "revise", feedback };
}

export async function reviewVerdict(target: ReviewTarget): Promise<Verdict> {
  const { reader } = trackerApis(target.env);
  const marker = target.state.specReviewMarker() ?? BEFORE_FIRST_FEED_ENTRY;
  const comments = await requesterCommentsSince(reader, issueIdOf(target.state), marker);
  const specEdited = remoteBranchSha(target.git, target.repoUrl, target.branch) !== target.state.parkedSha();
  return verdictOf(comments, specEdited);
}

export function resumeKindOf(verdict: Verdict): ResumeKind {
  return verdict.kind === "approved" ? "approval" : "revision";
}

export function applyVerdict(state: RunState, verdict: Verdict): void {
  if (verdict.kind === "approved") state.approveSpec();
  else state.requestRevision(verdict.feedback);
}

export function parkedRuns(db: FactoryDb): ParkedRun[] {
  return parkedRunsFor(db, "spec_review").flatMap((run) => {
    const agentRun = new RunState(db, run.id).agentRun();
    return agentRun === undefined ? [] : [{ id: run.id, issueId: agentRun.issueId, parkingAgentRunId: agentRun.id }];
  });
}

export function parkedIssueIds(env: FactoryEnv): Set<number> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    return new Set(parkedRuns(db).map((run) => run.issueId));
  } finally {
    db.close();
  }
}

// Moving the issue to Canceled queues no agent run, so the daemon looks for it.
export async function rejectCanceledSpecReviews(env: FactoryEnv): Promise<string[]> {
  const db = new FactoryDb(join(env.home, "factory.sqlite"));
  try {
    const apis = trackerApis(env);
    const rejected: string[] = [];
    for (const run of parkedRuns(db)) {
      if (await rejectIfCanceled(db, apis, run)) rejected.push(run.id);
    }
    return rejected;
  } finally {
    db.close();
  }
}

async function rejectIfCanceled(db: FactoryDb, apis: TrackerApis, run: ParkedRun): Promise<boolean> {
  try {
    if (!(await isCanceled(apis.reader, run.issueId))) return false;
    db.updateRun(run.id, { status: "rejected", message: REJECTED_MESSAGE, endedAt: new Date().toISOString() });
    log(`run ${run.id}: the requester rejected the spec`);
    await apis.agent.createComment(run.issueId, REJECTED_POST);
    return true;
  } catch (error) {
    log(`checking the spec review of run ${run.id} failed: ${(error as Error).message}`);
    return false;
  }
}

function issueIdOf(state: RunState): number {
  const agentRun = state.agentRun();
  if (!agentRun) throw new Error("the Align gate needs a request delegated in the tracker");
  return agentRun.issueId;
}
