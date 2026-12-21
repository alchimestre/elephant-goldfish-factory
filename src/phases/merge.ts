import { rmSync } from "node:fs";
import { join } from "node:path";
import type { RunContext, Spec } from "../context.ts";
import { GiveUpError } from "../errors.ts";
import { cloneLocal, fetchMain, headSha, isAncestor, pushFastForward, rebaseOnto, squashCommit, type GitContext } from "../git.ts";
import type { StateStore } from "../run-state.ts";
import { FAILURE_TAIL_CHARS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { installDependencies, runSuite } from "../suite.ts";
import { checkLatestMain } from "./baseline.ts";

export function syncWithMain(context: RunContext): string {
  const latestMain = fetchMain(context.git);
  if (!isAncestor(context.git, latestMain, "HEAD")) rebase(context, latestMain);
  return latestMain;
}

const MERGE_SHA_KEY = "merge_sha";

// The squash commit is recorded before the push; main containing it is what proves the push happened, even if the process died before noting it.
export function alreadyMergedSha(git: GitContext, state: StateStore): string | undefined {
  const recorded = state.get(MERGE_SHA_KEY);
  if (recorded === undefined) return undefined;
  return isAncestor(git, recorded, fetchMain(git)) ? recorded : undefined;
}

export async function mergePhase(context: RunContext, spec: Spec): Promise<string> {
  const merged = alreadyMergedSha(context.git, context.state);
  if (merged) {
    log(`already merged ${merged}`);
    return merged;
  }
  const latestMain = syncWithMain(context);
  const message = `${context.request.key}: ${context.request.title}\n\nSpec: ${spec.path}\nRun: ${context.id}`;
  const sha = squashCommit(context.git, latestMain, message);
  context.state.set(MERGE_SHA_KEY, sha);
  await verifyOnFreshClone(context, sha);
  context.reporter.assertNotCanceled();
  try {
    pushFastForward(context.git, context.repoUrl);
  } catch (error) {
    throw new GiveUpError("merge", `the fast-forward push was refused: ${(error as Error).message}`);
  }
  log(`merged ${sha}`);
  return sha;
}

function rebase(context: RunContext, latestMain: string): void {
  log("main moved; rebasing");
  try {
    rebaseOnto(context.git, latestMain);
  } catch (error) {
    throw new GiveUpError("merge", `the rebase onto main conflicts: ${(error as Error).message}`);
  }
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
