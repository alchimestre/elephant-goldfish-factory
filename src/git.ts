import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_LOCAL_TIMEOUT_MS, GIT_NETWORK_TIMEOUT_MS } from "./limits.ts";
import { baseSessionEnv } from "./session-env.ts";
import { shellQuote } from "./text.ts";

const READ_ONLY_PUSH_URL = "invalid://remote-is-read-only";
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
// A session can alter the worktree and .git contents, never .git/config; these close the remaining ways git runs worktree-supplied code.
const HARDENING = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export interface GitContext {
  cwd: string;
  sshCommand: string;
}

interface GitOptions {
  network?: boolean;
  env?: Record<string, string>;
}

export function deployKeySshCommand(keyPath: string): string {
  return `ssh -F /dev/null -i ${shellQuote(keyPath)} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=accept-new`;
}

// Trusted-side git never reads the operator's git configuration or the SSH agent; the deploy key is set only for network commands.
export function git(context: GitContext, args: string[], options: GitOptions = {}): string {
  const env = {
    ...baseSessionEnv(homedir()),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...(options.network ? { GIT_SSH_COMMAND: context.sshCommand } : {}),
    ...options.env,
  };
  return execFileSync("git", [...HARDENING, ...args], {
    cwd: context.cwd,
    env,
    timeout: options.network ? GIT_NETWORK_TIMEOUT_MS : GIT_LOCAL_TIMEOUT_MS,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function cloneReadOnly(context: GitContext, url: string, destination: string, branch: string): void {
  git(context, ["clone", "--no-hardlinks", "--branch", "main", "--", url, destination], { network: true });
  const clone = { ...context, cwd: destination };
  git(clone, ["remote", "set-url", "--push", "origin", READ_ONLY_PUSH_URL]);
  git(clone, ["checkout", "-b", branch]);
}

export function cloneLocal(context: GitContext, destination: string): void {
  git(context, ["clone", "--quiet", "--no-hardlinks", "--", context.cwd, destination]);
}

export function headSha(context: GitContext): string {
  return git(context, ["rev-parse", "HEAD"]).trim();
}

export function headTree(context: GitContext): string {
  return git(context, ["rev-parse", "HEAD^{tree}"]).trim();
}

// The index inside the worktree is session-writable (assume-unchanged, renames), so every snapshot is staged into a throwaway index.
function withScratchIndex<T>(body: (indexEnv: Record<string, string>) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "egf-index-"));
  try {
    return body({ GIT_INDEX_FILE: join(dir, "index") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stageSnapshot(context: GitContext, base: string, env: Record<string, string>, paths: string[]): void {
  git(context, ["read-tree", base], { env });
  git(context, ["add", "-A", "--", ...paths], { env });
}

const WHOLE_WORKTREE = ["."];

// Every path whose content differs from `base`, including deletions and both sides of a rename; ignored files are excluded.
export function changedFilesSince(context: GitContext, base: string): string[] {
  return withScratchIndex((env) => {
    stageSnapshot(context, base, env, WHOLE_WORKTREE);
    const listing = git(context, ["diff", "--cached", "--name-only", "--no-renames", "-z", base], { env });
    return listing.split("\0").filter(Boolean).sort();
  });
}

export interface FileDiff {
  path: string;
  added: number;
  removed: number;
  deleted: boolean;
}

// Binary files report "-" line counts and count as zero lines.
export function diffFiles(context: GitContext, base: string): FileDiff[] {
  const deletions = new Set(git(context, ["diff", "--name-only", "--diff-filter=D", "--no-renames", "-z", base, "HEAD"]).split("\0").filter(Boolean));
  const numstat = git(context, ["diff", "--numstat", "--no-renames", "-z", base, "HEAD"]);
  return numstat
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [added, removed, ...pathParts] = record.split("\t");
      const path = pathParts.join("\t");
      return { path, added: Number(added) || 0, removed: Number(removed) || 0, deleted: deletions.has(path) };
    });
}

// Commits exactly `paths` as they are on disk, on top of `parent`, then moves the branch and worktree to that commit.
export function commitSnapshot(context: GitContext, parent: string, message: string, paths: string[]): string {
  const commit = withScratchIndex((env) => {
    stageSnapshot(context, parent, env, paths);
    const tree = git(context, ["write-tree"], { env }).trim();
    return git(context, ["commit-tree", tree, "-p", parent, "-m", message]).trim();
  });
  git(context, ["reset", "--hard", "--quiet", commit]);
  return commit;
}

// Squashes the branch's tree onto `parent` as one commit.
export function squashCommit(context: GitContext, parent: string, message: string): string {
  const tree = git(context, ["rev-parse", "HEAD^{tree}"]).trim();
  const commit = git(context, ["commit-tree", tree, "-p", parent, "-m", message]).trim();
  git(context, ["reset", "--hard", "--quiet", commit]);
  return commit;
}

// The sandbox blocks pushes, not commits: whatever a session committed or changed is undone, even when the session threw.
export async function restoringHead<T>(context: GitContext, head: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } finally {
    resetTo(context, head, false);
  }
}

// The real index is deleted first: reset --hard skips entries a session marked assume-unchanged.
export function resetTo(context: GitContext, commit: string, removeIgnored: boolean): void {
  rmSync(join(context.cwd, ".git", "index"), { force: true });
  git(context, ["reset", "--hard", "--quiet", commit]);
  git(context, ["clean", removeIgnored ? "-fdxq" : "-fdq"]);
}

export function fetchMain(context: GitContext): string {
  git(context, ["fetch", "--quiet", "origin", "main"], { network: true });
  return git(context, ["rev-parse", "FETCH_HEAD"]).trim();
}

export function rebaseOnto(context: GitContext, commit: string): void {
  try {
    git(context, ["rebase", commit]);
  } catch (error) {
    git(context, ["rebase", "--abort"]);
    throw error;
  }
}

const MERGE_TREE_CONFLICT_STATUS = 1;

// A rebase cannot hand its stopped state to a session, so a conflict is committed as a merge of main with its markers in place; the session's resolution is committed on top.
// The branch is not moved: the caller records the commit first, so a death before the move leaves no marker tree that looks like finished work.
export function commitConflictMerge(context: GitContext, latestMain: string): { commit: string; files: string[] } {
  const { tree, files } = mergeTree(context, latestMain);
  const commit = git(context, ["commit-tree", tree, "-p", "HEAD", "-p", latestMain, "-m", "Merge main into the run branch"]).trim();
  return { commit, files };
}

function mergeTree(context: GitContext, latestMain: string): { tree: string; files: string[] } {
  let output: string;
  try {
    output = git(context, ["merge-tree", "--write-tree", "--name-only", "-z", "HEAD", latestMain]);
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    if (failed.status !== MERGE_TREE_CONFLICT_STATUS || typeof failed.stdout !== "string") throw error;
    output = failed.stdout;
  }
  const [tree, ...rest] = output.split("\0");
  const end = rest.indexOf("");
  return { tree: tree!, files: end < 0 ? rest : rest.slice(0, end) };
}

export function mergeBase(context: GitContext, first: string, second: string): string {
  return git(context, ["merge-base", first, second]).trim();
}

export function filesChangedBetween(context: GitContext, from: string, to: string): string[] {
  return git(context, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
}

export function isAncestor(context: GitContext, ancestor: string, descendant: string): boolean {
  try {
    git(context, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

export function pushFastForward(context: GitContext, url: string): void {
  git(context, ["push", "--", url, "HEAD:refs/heads/main"], { network: true });
}

const RUN_BRANCH_PREFIX = "factory/";

// A branch rewound by a re-align is replaced only while the remote still holds the tip the run last saw; anything else is the requester's push, left for the revision path.
export function pushBranch(context: GitContext, url: string, branch: string, lastSeenTip: string | undefined): "pushed" | "diverged" {
  if (!branch.startsWith(RUN_BRANCH_PREFIX)) throw new Error(`refusing to push ${branch}: only ${RUN_BRANCH_PREFIX} branches are pushed`);
  const remoteTip = remoteBranchSha(context, url, branch);
  const forward = remoteTip === undefined || isAncestor(context, remoteTip, "HEAD");
  if (!forward && remoteTip !== lastSeenTip) return "diverged";
  const lease = forward ? [] : [`--force-with-lease=refs/heads/${branch}:${lastSeenTip}`];
  git(context, ["push", ...lease, "--", url, `HEAD:refs/heads/${branch}`], { network: true });
  return "pushed";
}

export function remoteBranchSha(context: GitContext, url: string, branch: string): string | undefined {
  const listing = git(context, ["ls-remote", "--", url, `refs/heads/${branch}`], { network: true }).trim();
  return listing ? listing.split(/\s/)[0] : undefined;
}

export function fetchBranch(context: GitContext, url: string, branch: string): void {
  git(context, ["fetch", "--", url, `refs/heads/${branch}`], { network: true });
}

export function fastForwardToRemote(context: GitContext, url: string, branch: string): void {
  fetchBranch(context, url, branch);
  git(context, ["merge", "--ff-only", "FETCH_HEAD"]);
}
