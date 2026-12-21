import assert from "node:assert/strict";
import { test } from "node:test";
import { CAP_LIMITS, nonMergeOptions, RunCaps, taskFailureOptions, TOTAL_IMPLEMENTER_ATTEMPTS, type CapName } from "../src/caps.ts";
import { FactoryDb } from "../src/db.ts";
import { ESCALATION_ATTEMPTS, IMPLEMENTER_ATTEMPTS } from "../src/limits.ts";
import { memoryStore, RunState } from "../src/run-state.ts";

const FIRST_ATTEMPT = 1;
const ESCALATION_ATTEMPT = IMPLEMENTER_ATTEMPTS + ESCALATION_ATTEMPTS;

test("the caps hold the spec's starting values", () => {
  assert.deepEqual(CAP_LIMITS, { rework_rounds: 2, re_plans: 1, re_aligns: 1, spec_review_rounds: 3, merge_redos: 2 });
  assert.equal(TOTAL_IMPLEMENTER_ATTEMPTS, 3);
});

for (const cap of Object.keys(CAP_LIMITS) as CapName[]) {
  test(`${cap} can be taken exactly ${CAP_LIMITS[cap]} times`, () => {
    const caps = new RunCaps(memoryStore());
    for (let taken = 0; taken < CAP_LIMITS[cap]; taken += 1) caps.take(cap);
    assert.equal(caps.left(cap), 0);
    assert.throws(() => caps.take(cap), /cap is spent/);
  });
}

test("a resumed run sees the caps its earlier process spent", () => {
  const db = new FactoryDb(":memory:");
  db.createRun({ id: "run-1", repoUrl: "u", requestKey: "k", requestTitle: "t" });
  new RunCaps(new RunState(db, "run-1")).take("re_plans");
  const resumed = new RunCaps(new RunState(db, "run-1"));
  assert.equal(resumed.used("re_plans"), 1);
  assert.equal(resumed.left("re_plans"), 0);
  assert.equal(resumed.left("re_aligns"), CAP_LIMITS.re_aligns);
});

test("the task failure ladder offers another attempt until the escalation has run, then only routes back", () => {
  const caps = new RunCaps(memoryStore());
  assert.deepEqual(taskFailureOptions(caps, FIRST_ATTEMPT), ["continue", "re_plan", "re_align"]);
  assert.deepEqual(taskFailureOptions(caps, IMPLEMENTER_ATTEMPTS), ["continue", "re_plan", "re_align"]);
  assert.deepEqual(taskFailureOptions(caps, ESCALATION_ATTEMPT), ["re_plan", "re_align"]);
});

test("a spent re-plan or re-align cap removes its option from the ladder", () => {
  const caps = new RunCaps(memoryStore());
  caps.take("re_plans");
  assert.deepEqual(taskFailureOptions(caps, ESCALATION_ATTEMPT), ["re_align"]);
  caps.take("re_aligns");
  assert.deepEqual(taskFailureOptions(caps, ESCALATION_ATTEMPT), []);
  assert.deepEqual(taskFailureOptions(caps, FIRST_ATTEMPT), ["continue"]);
});

test("the non-merge routes keep the spec's order and drop a route whose cap is spent", () => {
  const caps = new RunCaps(memoryStore());
  assert.deepEqual(nonMergeOptions(caps), ["give_up", "re_align", "re_plan", "rework"]);
  caps.take("re_aligns");
  assert.deepEqual(nonMergeOptions(caps), ["give_up", "re_plan", "rework"]);
  caps.take("rework_rounds");
  caps.take("rework_rounds");
  caps.take("re_plans");
  assert.deepEqual(nonMergeOptions(caps), ["give_up"]);
});
