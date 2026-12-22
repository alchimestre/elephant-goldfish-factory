import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { changedFilesSince, commitConflictMerge, commitSnapshot, deployKeySshCommand, diffFiles, git, headSha, resetTo, type GitContext } from "../src/git.ts";

const created: string[] = [];

afterEach(() => {
  created.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function makeRepo(): { context: GitContext; base: string; file: (name: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "egf-git-test-"));
  created.push(dir);
  const context = { cwd: dir, sshCommand: "" };
  git(context, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, ".gitignore"), "ignored/\n");
  writeFileSync(join(dir, "a.txt"), "a\n");
  writeFileSync(join(dir, "b.txt"), "b\n");
  git(context, ["add", "-A"]);
  git(context, ["commit", "-q", "-m", "base"]);
  return { context, base: headSha(context), file: (name) => join(dir, name) };
}

test("a rename lists both the old and the new path", () => {
  const { context, base } = makeRepo();
  git(context, ["mv", "a.txt", "c.txt"]);
  assert.deepEqual(changedFilesSince(context, base), ["a.txt", "c.txt"]);
});

test("an edit hidden with assume-unchanged is still listed", () => {
  const { context, base, file } = makeRepo();
  git(context, ["update-index", "--assume-unchanged", "a.txt"]);
  writeFileSync(file("a.txt"), "edited\n");
  assert.deepEqual(changedFilesSince(context, base), ["a.txt"]);
});

test("untracked files are listed and ignored files are not", () => {
  const { context, base, file } = makeRepo();
  mkdirSync(file("ignored"));
  writeFileSync(file("ignored/x"), "x");
  writeFileSync(file("new.txt"), "n");
  assert.deepEqual(changedFilesSince(context, base), ["new.txt"]);
});

test("a snapshot commit holds exactly the listed paths as they are on disk, deletions included", () => {
  const { context, base, file } = makeRepo();
  rmSync(file("b.txt"));
  writeFileSync(file("a.txt"), "edited\n");
  writeFileSync(file("new.txt"), "n\n");
  writeFileSync(file("unlisted.txt"), "u\n");
  const commit = commitSnapshot(context, base, "snapshot", ["a.txt", "b.txt", "new.txt"]);
  assert.equal(headSha(context), commit);
  assert.deepEqual(git(context, ["ls-tree", "-r", "--name-only", commit]).trim().split("\n"), [".gitignore", "a.txt", "new.txt"]);
  assert.equal(git(context, ["show", `${commit}:a.txt`]), "edited\n");
});

test("a reset restores a file hidden with assume-unchanged and removes untracked files", () => {
  const { context, base, file } = makeRepo();
  git(context, ["update-index", "--assume-unchanged", "a.txt"]);
  writeFileSync(file("a.txt"), "edited\n");
  writeFileSync(file("new.txt"), "n");
  resetTo(context, base, false);
  assert.equal(readFileSync(file("a.txt"), "utf8"), "a\n");
  assert.equal(existsSync(file("new.txt")), false);
});

test("a reset removes ignored files only when asked", () => {
  const { context, base, file } = makeRepo();
  mkdirSync(file("ignored"));
  writeFileSync(file("ignored/x"), "x");
  resetTo(context, base, false);
  assert.equal(existsSync(file("ignored/x")), true);
  resetTo(context, base, true);
  assert.equal(existsSync(file("ignored/x")), false);
});

test("trusted git does not run a core.fsmonitor command planted in the repository config", () => {
  const { context, base, file } = makeRepo();
  const marker = file("../egf-fsmonitor-marker");
  const script = file("../egf-fsmonitor.sh");
  created.push(marker, script);
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(script, 0o755);
  execFileSync("git", ["config", "core.fsmonitor", script], { cwd: context.cwd });
  execFileSync("git", ["status"], { cwd: context.cwd, stdio: "ignore" });
  assert.equal(existsSync(marker), true, "the control run must trigger the hook");
  rmSync(marker);
  changedFilesSince(context, base);
  commitSnapshot(context, base, "snapshot", []);
  assert.equal(existsSync(marker), false);
});

test("the deploy key path is shell-quoted", () => {
  const command = deployKeySshCommand("/keys/it's here");
  assert.ok(command.includes(`-i '/keys/it'\\''s here'`));
});

test("diffFiles reports added and removed lines per file and marks deletions", () => {
  const { context, base, file } = makeRepo();
  writeFileSync(file("a.txt"), "a\nmore\nlines\n");
  writeFileSync(file("new.txt"), "n\n");
  rmSync(file("b.txt"));
  git(context, ["add", "-A"]);
  git(context, ["commit", "-q", "-m", "change"]);
  const diff = diffFiles(context, base).sort((left, right) => left.path.localeCompare(right.path));
  assert.deepEqual(diff, [
    { path: "a.txt", added: 2, removed: 0, deleted: false },
    { path: "b.txt", added: 0, removed: 1, deleted: true },
    { path: "new.txt", added: 1, removed: 0, deleted: false },
  ]);
});

test("a conflict merge is committed with its markers but the branch stays where it was", () => {
  const { context, file } = makeRepo();
  const fork = headSha(context);
  writeFileSync(file("a.txt"), "theirs\n");
  git(context, ["commit", "-q", "-am", "main change"]);
  const main = headSha(context);
  git(context, ["reset", "-q", "--hard", fork]);
  writeFileSync(file("a.txt"), "ours\n");
  git(context, ["commit", "-q", "-am", "branch change"]);
  const branchTip = headSha(context);
  const merge = commitConflictMerge(context, main);
  assert.deepEqual(merge.files, ["a.txt"]);
  assert.equal(headSha(context), branchTip);
  assert.deepEqual(git(context, ["rev-list", "--parents", "-n", "1", merge.commit]).trim().split(" ").slice(1), [branchTip, main]);
  assert.match(git(context, ["show", `${merge.commit}:a.txt`]), /^<<<<<<< /m);
});
