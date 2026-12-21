import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { GiveUpError } from "../src/errors.ts";
import { git } from "../src/git.ts";
import { baselinePhase } from "../src/phases/baseline.ts";
import { assertDiffWithinCap } from "../src/phases/implement.ts";
import { readConfig, resumedFromOf } from "../src/run.ts";
import type { Spec } from "../src/context.ts";
import { activateSandbox, cleanUp, runFixture, sandbox, SPEC_PATH } from "./support/run-fixture.ts";

const SPEC: Spec = { path: SPEC_PATH, acceptanceIds: new Set(["AC-1"]) };
const CAP_LINES = 20;
const OVER_CAP_LINES = CAP_LINES + 1;
const NO_SSH = "";

afterEach(cleanUp);

function commitLines(context: ReturnType<typeof runFixture>["context"], path: string, lines: number): void {
  mkdirSync(join(context.worktree, path, ".."), { recursive: true });
  writeFileSync(join(context.worktree, path), "line\n".repeat(lines));
  git(context.git, ["add", "-A"]);
  git(context.git, ["commit", "-q", "-m", `add ${path}`]);
}

test("the running diff after a task gives the run up over the cap and counts neither tests nor the spec", () => {
  const { context } = runFixture();
  commitLines(context, "test/big.test.ts", OVER_CAP_LINES);
  assert.doesNotThrow(() => assertDiffWithinCap(context, SPEC));
  commitLines(context, "src/big.ts", OVER_CAP_LINES);
  assert.throws(
    () => assertDiffWithinCap(context, SPEC),
    (error: unknown) => error instanceof GiveUpError && error.phase === "implement" && /split the request/.test(error.message),
  );
});

test("an invalid factory config gives the run up in baseline", () => {
  const { context } = runFixture();
  mkdirSync(join(context.worktree, ".factory"));
  writeFileSync(join(context.worktree, ".factory/config.yaml"), "tracker_project: EGF\n");
  assert.throws(() => readConfig(context.worktree), (error: unknown) => error instanceof GiveUpError && error.phase === "baseline" && /config check failed/.test(error.message));
});

test("an image that does not pull gives the run up in baseline", async () => {
  const { context } = runFixture({ env: {} as never });
  activateSandbox(sandbox({ ensureImage: async () => Promise.reject(new Error("image node:26 does not pull")) }));
  await assert.rejects(baselinePhase(context), (error: unknown) => error instanceof GiveUpError && error.phase === "baseline" && /does not pull/.test(error.message));
});

test("a parked run resumes as a usage-window resume, without a baseline check", () => {
  const stored = { id: "run-1", repoUrl: "u", status: "parked", pid: 1, specPath: null };
  assert.equal(resumedFromOf(stored, "usage_window", NO_SSH, false), "usage_window");
});
