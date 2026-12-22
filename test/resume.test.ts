import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FactoryDb, type StoredRun } from "../src/db.ts";
import { git, headSha, type GitContext } from "../src/git.ts";
import { RETENTION_MS } from "../src/limits.ts";
import { alreadyMergedSha } from "../src/phases/merge.ts";
import { collectGarbage, retentionCutoff } from "../src/retention.ts";
import { deadRuns, isPending, isProcessAlive, RunState, runProcessAlive, stepToResume } from "../src/run-state.ts";

const created: string[] = [];

afterEach(() => {
  created.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "egf-resume-test-"));
  created.push(dir);
  return dir;
}

function storedRun(id: string, status: string, pid: number): StoredRun {
  return { id, repoUrl: "git@example.test:org/repo.git", status, pid, specPath: null };
}

function openDb(home: string): FactoryDb {
  return new FactoryDb(join(home, "factory.sqlite"));
}

function startedRun(db: FactoryDb, id: string): RunState {
  db.createRun({ id, repoUrl: "git@example.test:org/repo.git", requestKey: "T-1", requestTitle: "title" });
  return new RunState(db, id);
}

test("a run is dead when its recorded process is gone or its pid now belongs to a later process", () => {
  const db = openDb(tempDir());
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(exited.pid), false);
  for (const id of ["alive", "reused"]) startedRun(db, id).recordProcessStart();
  db.setState("reused", "process_start", "Mon Jan  1 00:00:00 2001");
  const runs = [storedRun("alive", "running", process.pid), storedRun("reused", "running", process.pid), storedRun("dead", "running", exited.pid), storedRun("done", "merged", exited.pid)];
  assert.deepEqual(deadRuns(db, runs).map((run) => run.id), ["reused", "dead"]);
  db.close();
});

test("a run whose recorded start time is empty is never declared dead on it", () => {
  const db = openDb(tempDir());
  startedRun(db, "unknown");
  db.setState("unknown", "process_start", "");
  assert.equal(runProcessAlive(db, storedRun("unknown", "running", process.pid)), true);
  db.close();
});

test("a run takes over a dead process once", () => {
  const db = openDb(tempDir());
  startedRun(db, "run-1");
  const deadPid = db.getRun("run-1")!.pid;
  assert.equal(db.takeOverRun("run-1", deadPid, deadPid + 1), true);
  assert.equal(db.takeOverRun("run-1", deadPid, deadPid + 2), false);
  db.close();
});

test("a resume starts at the step after the last completed one", () => {
  assert.equal(stepToResume(undefined), "baseline");
  assert.equal(stepToResume("baseline"), "align");
  assert.equal(stepToResume("plan"), "implement");
  assert.equal(stepToResume("evaluate"), "merge");
  assert.equal(isPending("implement", "plan"), false);
  assert.equal(isPending("implement", "implement"), true);
  assert.equal(isPending("implement", "merge"), true);
});

test("a resumed task keeps its base commit, attempt and feedback", () => {
  const db = openDb(tempDir());
  const state = startedRun(db, "run-1");
  assert.equal(state.taskBase(0), undefined);
  state.startTask(0, "abc");
  state.recordFeedback("red suite");
  state.startAttempt(2);
  assert.equal(state.taskBase(0), "abc");
  assert.equal(state.taskBase(1), undefined);
  assert.deepEqual(state.resumeTask(), { attempt: 2, feedback: "red suite" });
  db.close();
});

test("a recorded process group is listed until its process ends", () => {
  const db = openDb(tempDir());
  const state = startedRun(db, "run-1");
  const tracker = state.groupTracker();
  tracker.started(4242);
  tracker.started(process.pid);
  tracker.ended(4242);
  assert.deepEqual(state.trackedProcessGroups().map((group) => group.pid), [process.pid]);
  assert.notEqual(state.trackedProcessGroups()[0]!.startedAt, "");
  db.close();
});

function commitFile(context: GitContext, name: string): string {
  writeFileSync(join(context.cwd, name), name);
  git(context, ["add", name]);
  git(context, ["commit", "-q", "-m", name]);
  return headSha(context);
}

test("a merge already on main is not pushed again", () => {
  const root = tempDir();
  const origin = { cwd: root, sshCommand: "" };
  git(origin, ["init", "-q", "--bare", "-b", "main", "origin.git"]);
  const work = { cwd: join(root, "work"), sshCommand: "" };
  git(origin, ["clone", "-q", "origin.git", "work"]);
  commitFile(work, "base");
  git(work, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const pushed = commitFile(work, "pushed");
  git(work, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const unpushed = commitFile(work, "unpushed");
  const db = openDb(root);
  const state = startedRun(db, "run-1");

  assert.equal(alreadyMergedSha(work, state), undefined);
  state.set("merge_sha", unpushed);
  assert.equal(alreadyMergedSha(work, state), undefined);
  state.set("merge_sha", pushed);
  assert.equal(alreadyMergedSha(work, state), pushed);
  db.close();
});

function endedRun(db: FactoryDb, home: string, id: string, endedAt: Date): string {
  startedRun(db, id);
  db.updateRun(id, { status: "merged", endedAt: endedAt.toISOString() });
  const runDir = join(home, "runs", id);
  for (const name of ["worktree", "hermes", "verify", "home-empty"]) mkdirSync(join(runDir, name), { recursive: true });
  writeFileSync(join(runDir, "tasks.json"), "{}");
  return runDir;
}

test("retention removes worktrees and sessions seven days after a run ends and keeps reports", () => {
  const home = tempDir();
  const db = openDb(home);
  const now = new Date("2026-12-21T12:00:00Z");
  const expired = endedRun(db, home, "expired", new Date(now.getTime() - RETENTION_MS - 1));
  const recent = endedRun(db, home, "recent", new Date(now.getTime() - RETENTION_MS + 1));
  const stillRunning = join(home, "runs", "running");
  startedRun(db, "running");
  mkdirSync(join(stillRunning, "worktree"), { recursive: true });

  assert.deepEqual(collectGarbage(home, db, now), ["expired"]);
  assert.equal(existsSync(join(expired, "worktree")), false);
  assert.equal(existsSync(join(expired, "hermes")), false);
  assert.equal(existsSync(join(expired, "tasks.json")), true);
  assert.equal(existsSync(join(recent, "worktree")), true);
  assert.equal(existsSync(join(stillRunning, "worktree")), true);
  assert.deepEqual(collectGarbage(home, db, now), []);
  assert.equal(retentionCutoff(now), new Date(now.getTime() - RETENTION_MS).toISOString());
  db.close();
});

test("a resume continues with the first task that is not done", () => {
  const state = startedRun(openDb(tempDir()), "run-tasks");
  assert.equal(state.tasksDone(), 0);
  state.completeTask(0);
  state.completeTask(1);
  assert.equal(state.tasksDone(), 2);
});
