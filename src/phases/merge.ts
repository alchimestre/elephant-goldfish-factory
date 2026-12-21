import { join } from "node:path";
import type { RunContext, Spec } from "../context.ts";
import { GiveUpError } from "../errors.ts";
import { cloneLocal, fetchMain, headSha, isAncestor, pushFastForward, rebaseOnto, squashCommit } from "../git.ts";
import { FAILURE_TAIL_CHARS } from "../limits.ts";
import { log, tail } from "../log.ts";
import { installDependencies, runSuite } from "../suite.ts";

export function syncWithMain(context: RunContext): string {
  const latestMain = fetchMain(context.git);
  if (!isAncestor(context.git, latestMain, "HEAD")) rebase(context, latestMain);
  return latestMain;
}

export async function mergePhase(context: RunContext, spec: Spec): Promise<string> {
  const latestMain = syncWithMain(context);
  const message = `${context.request.key}: ${context.request.title}\n\nSpec: ${spec.path}\nRun: ${context.id}`;
  const sha = squashCommit(context.git, latestMain, message);
  await verifyOnFreshClone(context, sha);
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
  cloneLocal(context.git, verifyDir);
  const fresh: RunContext = { ...context, worktree: verifyDir, git: { ...context.git, cwd: verifyDir } };
  if (headSha(fresh.git) !== sha) throw new GiveUpError("merge", "the verification clone is not at the commit to merge");
  const command = context.config.install_command;
  if (command) {
    const install = await installDependencies(fresh, "merge", command);
    if (!install.ok) throw new GiveUpError("merge", `install_command failed on the verification clone:\n${tail(install.output, FAILURE_TAIL_CHARS)}`);
  }
  const suite = await runSuite(fresh, "merge");
  if (!suite.ok) throw new GiveUpError("merge", `the suite is red on the commit to merge:\n${tail(suite.output, FAILURE_TAIL_CHARS)}`);
}
