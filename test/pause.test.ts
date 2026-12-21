import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { CONFIG_PATH, parseFactoryConfig } from "../src/config.ts";
import { FactoryDb } from "../src/db.ts";
import { GiveUpError, ParkedError } from "../src/errors.ts";
import { parkedRunsFor, PARK_REASON_KEY } from "../src/run-state.ts";
import { FAILURE_TAIL_CHARS } from "../src/limits.ts";
import { assertMainGreen } from "../src/phases/baseline.ts";
import { pauseRepository, readRepositoryConfig, withPausedFlag } from "../src/repository.ts";
import { assertTrackerColumns, missingColumns, requiredColumns } from "../src/tracker/columns.ts";

const CONFIG = `# factory config
tracker_project: EGF
test_command: npm test   # run in the container
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
install_command: npm ci --no-audit --no-fund --prefer-offline --loglevel=error --fund=false
`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "egf-pause-test-"));
});

afterEach(() => {
  mock.restoreAll();
  rmSync(root, { recursive: true, force: true });
});

function runGit(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function seedRemote(configText: string): string {
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  runGit(root, "init", "--quiet", "--bare", "--initial-branch=main", bare);
  runGit(root, "init", "--quiet", "--initial-branch=main", seed);
  runGit(seed, "config", "core.hooksPath", "/dev/null");
  execFileSync("mkdir", ["-p", join(seed, ".factory")]);
  writeFileSync(join(seed, CONFIG_PATH), configText);
  runGit(seed, "add", ".");
  runGit(seed, "commit", "--quiet", "-m", "seed");
  runGit(seed, "push", "--quiet", bare, "HEAD:refs/heads/main");
  return `file://${bare}`;
}

test("a red suite pauses the repository with the tail of its output; a green one does not", () => {
  const output = `${"x".repeat(FAILURE_TAIL_CHARS)}the failing test`;
  assert.throws(
    () => assertMainGreen({ ok: false, output, timedOut: false, exitCode: 1 }),
    (error: unknown) => error instanceof ParkedError && error.reason === "repository_paused" && error.message.endsWith("the failing test") && !error.message.includes("x".repeat(FAILURE_TAIL_CHARS + 1)),
  );
  assertMainGreen({ ok: true, output: "", timedOut: false, exitCode: 0 });
});

test("a container that did not run, ran out of memory or timed out gives the run up instead of pausing", () => {
  for (const suite of [{ exitCode: 125, timedOut: false }, { exitCode: 137, timedOut: false }, { exitCode: null, timedOut: true }]) {
    assert.throws(
      () => assertMainGreen({ ok: false, output: "docker: error", ...suite }),
      (error: unknown) => error instanceof GiveUpError && !(error instanceof ParkedError) && error.phase === "baseline",
    );
  }
});

test("the Needs human column is always required and Spec review only with the Align gate on", () => {
  assert.deepEqual(requiredColumns({ align_gate: false }), ["Needs human"]);
  assert.deepEqual(requiredColumns({ align_gate: true }), ["Needs human", "Spec review"]);
  assert.deepEqual(missingColumns(["Todo", "Needs human"], { align_gate: true }), ["Spec review"]);
  assert.deepEqual(missingColumns(["Todo", "Needs human"], { align_gate: false }), []);
});

test("column validation reads the tracker project and names the missing columns", async () => {
  mock.method(globalThis, "fetch", async () => Response.json({ columns: [{ name: "Todo" }, { name: "Needs human" }] }));
  const env = { planUrl: "https://tracker.example", planApiKey: "key" } as Parameters<typeof assertTrackerColumns>[0];
  await assertTrackerColumns(env, { tracker_project: "EGF", align_gate: false });
  await assert.rejects(assertTrackerColumns(env, { tracker_project: "EGF", align_gate: true }), /Spec review/);
});

test("setting the paused flag keeps comments and long values and is stable when applied again", () => {
  const paused = withPausedFlag(CONFIG, true);
  assert.equal(paused, `${CONFIG}paused: true\n`);
  assert.equal(withPausedFlag(paused, true), paused);
  assert.equal(withPausedFlag(paused, false), `${CONFIG}paused: false\n`);
  assert.equal(parseFactoryConfig(paused).paused, true);
});

test("an existing paused line changes in place and keeps its comment", () => {
  const text = `paused: false  # operator sets this\n${CONFIG}`;
  assert.equal(withPausedFlag(text, true), `paused: true  # operator sets this\n${CONFIG}`);
  assert.equal(withPausedFlag(CONFIG.trimEnd(), true), `${CONFIG}paused: true\n`);
});

test("pausing commits paused: true to main once, and reading the config shows it", () => {
  const url = seedRemote(CONFIG);
  assert.equal(readRepositoryConfig("ssh", url).paused, false);
  pauseRepository("ssh", url);
  pauseRepository("ssh", url);
  assert.equal(readRepositoryConfig("ssh", url).paused, true);
  const clone = join(root, "verify");
  runGit(root, "clone", "--quiet", url, clone);
  assert.equal(readFileSync(join(clone, CONFIG_PATH), "utf8"), `${CONFIG}paused: true\n`);
  assert.equal(runGit(clone, "rev-list", "--count", "HEAD").trim(), "2");
});

test("a paused run is listed oldest first and resumes through the same take-over as a dead one, once", () => {
  const db = new FactoryDb(join(root, "factory.sqlite"));
  for (const id of ["run-a", "run-b", "run-c"]) db.createRun({ id, repoUrl: "repo-1", requestKey: id, requestTitle: id });
  for (const id of ["run-a", "run-b"]) {
    db.updateRun(id, { status: "parked" });
    db.setState(id, PARK_REASON_KEY, "repository_paused");
  }
  assert.deepEqual(parkedRunsFor(db, "repository_paused").map((run) => run.id), ["run-a", "run-b"]);
  const pausedPid = db.getRun("run-a")!.pid;
  assert.equal(db.takeOverRun("run-a", pausedPid, pausedPid + 1), true);
  assert.equal(db.takeOverRun("run-a", pausedPid, pausedPid + 2), false);
  assert.equal(db.getRun("run-a")!.status, "running");
  assert.deepEqual(parkedRunsFor(db, "repository_paused").map((run) => run.id), ["run-b"]);
  db.close();
});
