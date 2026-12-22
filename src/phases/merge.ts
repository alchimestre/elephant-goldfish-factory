import { rmSync } from "node:fs";
import { join } from "node:path";
import type { RunContext, Spec } from "../context.ts";
import { GiveUpError } from "../errors.ts";
import { cloneLocal, diffFiles, fetchMain, filesChangedBetween, headSha, headTree, isAncestor, mergeBase, pushFastForward, squashCommit, type GitContext } from "../git.ts";
import type { StateStore } from "../run-state.ts";
import { CAP_LIMITS, RunCaps } from "../caps.ts";
import { FAILURE_TAIL_CHARS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { installDependencies, runSuite } from "../suite.ts";
import { checkLatestMain } from "./baseline.ts";
import type { EvaluateRerun } from "./evaluate.ts";
import { conflictRecord, finishConflictTask, forgetConflict, rebaseOntoMain } from "./rebase.ts";

export type Reevaluate = (rerun: EvaluateRerun) => Promise<void>;

const MERGE_SHA_KEY = "merge_sha";
const REDO_MAIN_KEY = "merge_redo_main";
const REDO_REVIEWERS_KEY = "merge_redo_reviewers";
const FLAG_ON = "1";
const FLAG_OFF = "0";

// The squash commit is recorded before the push; main containing it is what proves the push happened, even if the process died before noting it.
export function alreadyMergedSha(git: GitContext, state: StateStore): string | undefined {
  const recorded = state.get(MERGE_SHA_KEY);
  if (recorded === undefined) return undefined;
  return isAncestor(git, recorded, fetchMain(git)) ? recorded : undefined;
}

export async function mergePhase(context: RunContext, spec: Spec, reevaluate: Reevaluate): Promise<string> {
  const merged = alreadyMergedSha(context.git, context.state);
  if (merged) {
    log(`already merged ${merged}`);
    return merged;
  }
  if (context.state.get(REDO_MAIN_KEY)) await completeRedo(context, spec, reevaluate);
  for (;;) {
    const latestMain = fetchMain(context.git);
    if (!isAncestor(context.git, latestMain, "HEAD")) {
      startRedo(context, latestMain);
      await completeRedo(context, spec, reevaluate);
      continue;
    }
    assertEvaluatedCommit(context);
    const sha = await squashAndVerify(context, spec, latestMain);
    context.reporter.assertNotCanceled();
    if (pushed(context)) {
      log(`merged ${sha}`);
      return sha;
    }
  }
}

// Extension hooks run around Evaluate and a session can commit; only the commit and tree Evaluate passed may merge. A resume after the squash is at the recorded squash commit.
function assertEvaluatedCommit(context: RunContext): void {
  const evaluated = context.state.evaluated();
  if (!evaluated) throw new GiveUpError("merge", "Evaluate recorded no passing commit to merge");
  const head = headSha(context.git);
  const sameCommit = head === evaluated.head || head === context.state.get(MERGE_SHA_KEY);
  if (!sameCommit || headTree(context.git) !== evaluated.tree) throw new GiveUpError("merge", "the branch changed after Evaluate passed; only what Evaluate checked may merge");
}

async function squashAndVerify(context: RunContext, spec: Spec, latestMain: string): Promise<string> {
  const message = `${context.request.key}: ${context.request.title}\n\nSpec: ${spec.path}\nRun: ${context.id}`;
  const sha = squashCommit(context.git, latestMain, message);
  context.state.set(MERGE_SHA_KEY, sha);
  await verifyOnFreshClone(context, sha);
  return sha;
}

// A refused push is a redo only when main moved; the next pass fetches the new main.
function pushed(context: RunContext): boolean {
  try {
    pushFastForward(context.git, context.repoUrl);
    return true;
  } catch (error) {
    if (isAncestor(context.git, fetchMain(context.git), "HEAD")) throw new GiveUpError("merge", `the fast-forward push was refused: ${(error as Error).message}`);
    return false;
  }
}

// A redo whose Evaluate sent the run elsewhere is over; the next pass through Merge starts from what main is then.
export function abandonRedo(context: RunContext): void {
  context.state.set(REDO_MAIN_KEY, "");
}

function startRedo(context: RunContext, latestMain: string): void {
  const { state } = context;
  const caps = new RunCaps(state);
  if (caps.left("merge_redos") <= 0) throw new GiveUpError("merge", `main moved again after ${caps.used("merge_redos")} redos; the redo cap is spent`);
  const reviewersFlag = rebaseTouchesDiff(context, latestMain) ? FLAG_ON : FLAG_OFF;
  context.db.transaction(() => {
    caps.take("merge_redos");
    forgetConflict(context);
    state.set(REDO_REVIEWERS_KEY, reviewersFlag);
    state.set(REDO_MAIN_KEY, latestMain);
  });
  log(`main moved before the merge: redo ${caps.used("merge_redos")} of ${CAP_LIMITS.merge_redos}`);
}

function rebaseTouchesDiff(context: RunContext, latestMain: string): boolean {
  const forkPoint = mergeBase(context.git, "HEAD", latestMain);
  const ours = new Set(diffFiles(context.git, forkPoint).map((file) => file.path));
  return filesChangedBetween(context.git, forkPoint, latestMain).some((path) => ours.has(path));
}

// Every step is safe to run again, so a dead run resumes here: the rebase is skipped once done and the reevaluation runs until the marker is cleared.
async function completeRedo(context: RunContext, spec: Spec, reevaluate: Reevaluate): Promise<void> {
  const { state } = context;
  const main = state.get(REDO_MAIN_KEY)!;
  if (!isAncestor(context.git, main, "HEAD")) await rebaseOntoMain(context, spec, main);
  await finishConflictTask(context, spec);
  const rerunReviewers = state.get(REDO_REVIEWERS_KEY) === FLAG_ON || conflictRecord(context) !== undefined;
  await reevaluate({ base: main, rerunReviewers });
  state.set(REDO_MAIN_KEY, "");
}

// The suite runs on a fresh clone of the commit that is pushed, so nothing a session left in the worktree can differ from what merges.
async function verifyOnFreshClone(context: RunContext, sha: string): Promise<void> {
  const verifyDir = join(context.dir, "verify");
  rmSync(verifyDir, { recursive: true, force: true });
  cloneLocal(context.git, verifyDir);
  const fresh: RunContext = { ...context, worktree: verifyDir, git: { ...context.git, cwd: verifyDir } };
  if (headSha(fresh.git) !== sha) throw new GiveUpError("merge", "the verification clone is not at the commit to merge");
  const command = context.config.install_command;
  if (command) {
    const install = await installDependencies(fresh, "merge", command);
    if (!install.ok) throw new GiveUpError("merge", `install_command failed on the verification clone:\n${tail(install.output, FAILURE_TAIL_CHARS)}`);
  }
  const suite = await runSuite(fresh, "merge");
  if (suite.ok) return;
  await checkLatestMain(context);
  throw new GiveUpError("merge", `the suite is red on the commit to merge:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
}
